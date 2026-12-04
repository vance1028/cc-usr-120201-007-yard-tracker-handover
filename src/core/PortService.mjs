import { TrackLog, naiveLastGatewayCoverage, coordinateOnlyDedupe } from "./track-merger.mjs";
import {
  parseTime,
  toIso,
  fmtClock,
  pointInPolygon,
  normalizePosition,
  slug,
} from "./util.mjs";

/** 网关分类色固定顺序（已通过 CVD/对比度校验），颜色跟随网关身份，不随排名变化。 */
export const GATEWAY_COLORS = ["#2563eb", "#0d9488", "#7c3aed", "#d97706", "#db2777"];

const DEFAULT_SIM = {
  probeMinReports: 2,
  probeSpanMs: 90_000,
  probeFreshMs: 180_000,
  probeTimeoutMs: 300_000,
  drainMaxMs: 480_000,
  offlineGraceMs: 30_000,
  lateWindowMs: 600_000,
  gapTimeMs: 900_000,
  contactFreshMs: 360_000,
  dualWindowMs: 300_000,
};

const COMMIT_REASON_LABEL = {
  "drain-complete": "旧区排空回执完成",
  "old-gateway-offline": "旧网关失联超时兜底",
  "drain-timeout": "排空窗口超时",
  "operator-manual": "调度员人工确认",
};

export class PortService {
  constructor() {
    this.mode = "live"; // "live" | "replay"
    this.pack = null;
    this.sim = { ...DEFAULT_SIM };
    this.nowMs = null;

    this.gateways = new Map(); // id -> gateway runtime
    this.zones = new Map(); // id -> zone
    this.devices = new Map(); // deviceId -> registration
    this.vehicles = new Map(); // vehicleId -> vehicle binding
    this.vehicleByDevice = new Map(); // deviceId -> vehicleId
    this.shifts = new Map(); // shiftId -> shift runtime

    this.releases = new Map(); // `${configId}@${version}` -> release runtime
    this.configTimeline = new Map(); // deviceId -> applied entries

    this.tracksByDevice = new Map(); // deviceId -> Map(epoch -> TrackLog)
    this.contactIndex = new Map(); // deviceId -> Map(gatewayId -> {lastAt,count})

    this.handovers = new Map(); // handoverId -> h
    this.handoversByDevice = new Map(); // deviceId -> [handoverId]
    this.handoverSeq = 0;

    this.alarms = new Map(); // alarmId -> alarm
    this.items = new Map(); // itemId -> item
    this.commands = [];
    this.auditLog = [];
    this.records = [];
    this.processedEventIds = new Set();
    this.ingestErrors = [];
  }

  now() {
    return this.nowMs ?? Date.now();
  }

  audit(at, kind, message, detail = null) {
    this.auditLog.push({ at: at ?? this.now(), kind, message, detail });
    if (this.auditLog.length > 500) this.auditLog.shift();
  }

  // ---------------------------------------------------------------- 场景装载

  loadPack(pack) {
    this.mode = "replay";
    this.pack = pack;
    this.sim = { ...DEFAULT_SIM, ...(pack.simulation ?? {}) };

    pack.gateways.forEach((gw, i) => {
      this.gateways.set(gw.id, {
        id: gw.id,
        name: gw.name ?? gw.id,
        area: gw.area ?? null,
        position: normalizePosition(gw.position),
        coverageRadius: gw.coverageRadius ?? null,
        colorIndex: i % GATEWAY_COLORS.length,
        color: GATEWAY_COLORS[i % GATEWAY_COLORS.length],
        status: "online",
        offlineAt: null,
        lastSeenAt: null,
        seenCount: 0,
      });
    });

    for (const zone of pack.zones ?? []) {
      this.zones.set(zone.id, { ...zone, polygon: zone.polygon });
    }

    for (const device of pack.devices ?? []) {
      this.devices.set(device.id, { ...device, registeredAtMs: parseTime(device.registeredAt) });
    }

    for (const v of pack.vehicles ?? []) {
      if (!this.devices.has(v.deviceId)) {
        this.devices.set(v.deviceId, {
          id: v.deviceId,
          kind: "vehicle_tracker",
          hardwareEpoch: v.hardwareEpoch ?? "hw-1",
          registeredAt: v.registeredAt ?? null,
          registeredAtMs: parseTime(v.registeredAt),
        });
      }
      const shift = {
        ...v.shift,
        startsAtMs: parseTime(v.shift.startsAt),
        endsAtMs: parseTime(v.shift.endsAt),
        closedAt: null,
      };
      this.shifts.set(shift.shiftId, shift);
      const vehicle = {
        ...v,
        driver: {
          ...v.driver,
          validFromMs: parseTime(v.driver?.validFrom),
          validToMs: parseTime(v.driver?.validTo),
        },
        allowedZones: (v.allowedZones ?? []).map((g) => ({
          ...g,
          validFromMs: parseTime(g.validFrom),
          validToMs: parseTime(g.validTo),
        })),
        shiftRuntimeId: shift.shiftId,
      };
      this.vehicles.set(v.vehicleId, vehicle);
      this.vehicleByDevice.set(v.deviceId, v.vehicleId);
    }

    for (const rel of pack.configReleases ?? []) {
      this.releases.set(`${rel.configId}@${rel.version}`, {
        ...rel,
        issuedAtMs: parseTime(rel.issuedAt),
        pushed: false,
        pushedAt: null,
      });
    }
    return this;
  }

  // ---------------------------------------------------------------- 时钟

  tick(nowMs) {
    const t = Number.isFinite(Number(nowMs)) ? Number(nowMs) : this.now();
    this.nowMs = this.nowMs === null ? t : Math.max(this.nowMs, t);
    const now = this.nowMs;

    for (const rel of this.releases.values()) {
      if (!rel.pushed && rel.issuedAtMs !== null && rel.issuedAtMs <= now) {
        this.publishRelease(rel);
      }
    }

    for (const h of [...this.handovers.values()]) {
      if (h.status === "active") {
        if (h.phase === "probe" && this.probeSatisfied(h, now)) {
          this.enterDraining(h, now);
        }
        if (h.status === "active" && h.phase === "drain") {
          if (h.drain.oldOfflineAt && now >= h.drain.oldOfflineAt + this.sim.offlineGraceMs) {
            this.commitHandover(h, "old-gateway-offline", now);
          } else if (h.drain.deadlineAt && now >= h.drain.deadlineAt) {
            this.commitHandover(h, "drain-timeout", now);
          }
        }
      } else if (h.status === "committed" && !h.lateClosedAt && h.commit?.at) {
        if (now >= h.commit.at + this.sim.lateWindowMs) {
          h.lateClosedAt = now;
          this.resolveItem(`item:late-collection:${h.id}`, {
            by: "late-window-closed",
            at: now,
            note: "迟到收集窗口结束，未再有未处理的旧网关数据",
          });
          this.addTimeline(h, now, "迟到收集窗口关闭");
        }
      }
    }
  }

  // ---------------------------------------------------------------- 入口

  ingest(record) {
    if (!record || typeof record !== "object") throw new Error("记录必须是对象");
    if (!record.eventId) throw new Error("记录缺少 eventId");
    if (this.processedEventIds.has(record.eventId)) {
      return { duplicate: true, eventId: record.eventId };
    }
    const at = parseTime(record.receivedAt) ?? this.nowMs ?? Date.now();
    this.tick(at);
    this.processedEventIds.add(record.eventId);
    this.records.push(record);

    const result = this.route(record);

    // 记录处理可能带来新证据/新配置版本，再跑一次时间驱动判定与告警裁决
    this.tick(this.nowMs);
    if (record.type === "track_packet" || record.type === "config_ack") {
      this.reconcileAlarms(record.type === "config_ack" ? "config-ack" : "ingest");
    }
    return { duplicate: false, result };
  }

  route(record) {
    switch (record.type) {
      case "gateway_seen":
        return this.handleGatewaySeen(record);
      case "gateway_status":
      case "gateway_offline":
        return this.handleGatewayStatus(record);
      case "track_packet":
        return this.handleTrack(record);
      case "config_ack":
        return this.handleConfigAck(record);
      case "command_receipt":
        return this.handleCommandReceipt(record);
      case "handover_drain_complete":
        return this.handleDrainCompleteEvent(record);
      case "handover_requested":
        return this.handleDeviceHandoverRequest(record);
      case "shift_closed":
        return this.handleShiftClosed(record);
      case "operator_action":
        return this.handleOperatorAction(record);
      default:
        this.audit(parseTime(record.observedAt) ?? this.now(), "未知事件类型", record.type, record.eventId);
        return { ignored: true };
    }
  }

  // ---------------------------------------------------------------- 登记/查询

  vehicleForDevice(deviceId) {
    const vehicleId = this.vehicleByDevice.get(deviceId);
    return vehicleId ? this.vehicles.get(vehicleId) : null;
  }

  shiftForDevice(deviceId, at = this.now()) {
    const v = this.vehicleForDevice(deviceId);
    if (!v) return null;
    const shift = this.shifts.get(v.shiftRuntimeId);
    if (!shift) return null;
    if (at !== undefined && at !== null) {
      if (shift.startsAtMs !== null && at < shift.startsAtMs) return null;
      if (shift.endsAtMs !== null && at > shift.endsAtMs) return null;
    }
    return shift;
  }

  shiftIdForDevice(deviceId, at = this.now()) {
    return this.shiftForDevice(deviceId, at)?.shiftId ?? null;
  }

  responsibleFor(deviceId, at = this.now()) {
    const v = this.vehicleForDevice(deviceId);
    let gwId = v?.initialGatewayId ?? null;
    for (const hId of this.handoversByDevice.get(deviceId) ?? []) {
      const h = this.handovers.get(hId);
      if (h && h.status === "committed" && h.commit?.at != null && h.commit.at <= at) {
        gwId = h.toGatewayId;
      }
    }
    return gwId;
  }

  activeHandoverForDevice(deviceId) {
    for (const hId of this.handoversByDevice.get(deviceId) ?? []) {
      const h = this.handovers.get(hId);
      if (h?.status === "active") return h;
    }
    return null;
  }

  // ---------------------------------------------------------------- 事项

  openItem(spec) {
    const existing = this.items.get(spec.id);
    if (existing && existing.status === "open") {
      Object.assign(existing, spec, { updatedAt: this.now() });
      return existing;
    }
    const item = {
      status: "open",
      openedAt: this.now(),
      resolvedAt: null,
      resolvedBy: null,
      resolution: null,
      ...spec,
    };
    this.items.set(spec.id, item);
    return item;
  }

  resolveItem(itemId, { by = "system", at = null, note = null, disposition = "resolved" } = {}) {
    const item = this.items.get(itemId);
    if (!item) return null;
    if (item.status !== "open") return item;
    item.status = disposition === "dismissed" ? "dismissed" : "resolved";
    item.resolvedAt = at ?? this.now();
    item.resolvedBy = by;
    item.resolution = note ?? disposition;
    return item;
  }

  // ---------------------------------------------------------------- 网关可见性

  registerGatewayIfMissing(gwId, name = null) {
    let gw = this.gateways.get(gwId);
    if (!gw) {
      const colorIndex = this.gateways.size % GATEWAY_COLORS.length;
      gw = {
        id: gwId,
        name: name ?? gwId,
        area: null,
        position: null,
        coverageRadius: null,
        colorIndex,
        color: GATEWAY_COLORS[colorIndex],
        status: "online",
        offlineAt: null,
        lastSeenAt: null,
        seenCount: 0,
        autoRegistered: true,
      };
      this.gateways.set(gwId, gw);
      this.audit(this.now(), "网关自动登记", gwId);
    }
    return gw;
  }

  updateContact(deviceId, gwId, at) {
    if (!this.contactIndex.has(deviceId)) this.contactIndex.set(deviceId, new Map());
    const map = this.contactIndex.get(deviceId);
    const prev = map.get(gwId);
    map.set(gwId, {
      lastAt: at ?? prev?.lastAt ?? this.now(),
      count: (prev?.count ?? 0) + 1,
    });
  }

  evaluateDualVisibility(deviceId) {
    const contacts = this.contactIndex.get(deviceId);
    if (!contacts) return;
    const entries = [...contacts.entries()].filter(([, c]) => c.lastAt != null);
    if (entries.length < 2) return;
    // 任意两个网关的最近联系时间彼此接近，即存在重叠收听
    let pair = null;
    for (let i = 0; i < entries.length; i += 1) {
      for (let j = i + 1; j < entries.length; j += 1) {
        const [ga, ca] = entries[i];
        const [gb, cb] = entries[j];
        if (Math.abs(ca.lastAt - cb.lastAt) <= this.sim.dualWindowMs) {
          pair = [ga, gb];
        }
      }
    }
    if (!pair) return;
    const id = `item:dual-visibility:${deviceId}`;
    const item = this.items.get(id);
    if (item && item.status === "open") {
      item.detail = `网关 ${pair[0]} 与 ${pair[1]} 在重叠区同时收听该终端（观测事实，不等于归属）`;
      return;
    }
    // 接管已有提交/撤回结论后，重叠收听是常态观测事实，不再重新生成待办事项
    if (item && item.status !== "open") return;
    this.openItem({
      id,
      kind: "dual-visibility",
      code: "dual-gateway-visibility",
      severity: "info",
      deviceId,
      title: `双网关同时可见：${pair[0]} / ${pair[1]}`,
      detail: "两个网关都听到同一终端；归属以接管状态机为准，不能按最后上报者强制切换",
      gateways: pair,
    });
  }

  handleGatewaySeen(record) {
    const payload = record.payload ?? {};
    const gwId = record.gatewayId ?? payload.gatewayId ?? payload.actor;
    if (!gwId) throw new Error(`gateway_seen ${record.eventId} 缺少 gatewayId`);
    const gw = this.registerGatewayIfMissing(gwId, payload.gatewayName);
    const obsAt = parseTime(record.observedAt) ?? this.nowMs;
    gw.lastSeenAt = Math.max(gw.lastSeenAt ?? 0, obsAt);
    gw.seenCount += 1;
    if (gw.status !== "online") {
      gw.status = "online";
      gw.offlineAt = null;
      this.audit(obsAt, "网关恢复在线", gwId);
    }
    this.updateContact(record.deviceId, gwId, obsAt);

    for (const hId of this.handoversByDevice.get(record.deviceId) ?? []) {
      const h = this.handovers.get(hId);
      if (h?.status === "active" && h.toGatewayId === gwId) {
        if (!h.probe.reports.some((r) => r.eventId === record.eventId)) {
          h.probe.reports.push({
            eventId: record.eventId,
            at: obsAt,
            receivedAt: parseTime(record.receivedAt),
            rssi: payload.rssi ?? null,
            contact: payload.contact ?? "stable",
          });
        }
      }
    }
    this.evaluateDualVisibility(record.deviceId);
    return { gatewayId: gwId };
  }

  handleGatewayStatus(record) {
    const payload = record.payload ?? {};
    const gwId = record.gatewayId ?? payload.gatewayId ?? payload.gateway;
    if (!gwId) throw new Error(`gateway_status ${record.eventId} 缺少 gatewayId`);
    const gw = this.registerGatewayIfMissing(gwId);
    const status = payload.status ?? (record.type === "gateway_offline" ? "offline" : "online");
    const at = parseTime(record.observedAt) ?? this.nowMs;
    if (status === "offline") {
      gw.status = "offline";
      gw.offlineAt = at;
      this.audit(at, "网关离线", `${gwId}：${payload.reason ?? "未说明原因"}`);
      for (const hId of this.handoversByDevice.get(record.deviceId ?? "*") ?? []) {
        const h = this.handovers.get(hId);
        if (h && h.status === "active" && h.fromGatewayId === gwId && !h.drain.oldOfflineAt) {
          h.drain.oldOfflineAt = at;
          this.addTimeline(h, at, `旧网关 ${gwId} 突然离线`, payload.reason ?? null);
        }
      }
      // 网关状态事件可能不带 deviceId（全局网关事件）
      if (!record.deviceId) {
        for (const h of this.handovers.values()) {
          if (h.status === "active" && h.fromGatewayId === gwId && !h.drain.oldOfflineAt) {
            h.drain.oldOfflineAt = at;
            this.addTimeline(h, at, `旧网关 ${gwId} 突然离线`, payload.reason ?? null);
          }
        }
      }
    } else {
      gw.status = "online";
      gw.offlineAt = null;
      gw.lastSeenAt = Math.max(gw.lastSeenAt ?? 0, at);
      this.audit(at, "网关恢复在线", gwId);
    }
    return { gatewayId: gwId, status };
  }

  // ---------------------------------------------------------------- 轨迹

  handleTrack(record) {
    const deviceId = record.deviceId;
    if (!this.devices.has(deviceId)) {
      this.devices.set(deviceId, {
        id: deviceId,
        kind: "vehicle_tracker",
        hardwareEpoch: record.payload?.hardwareEpoch ?? "hw-unknown",
        registeredAt: null,
        registeredAtMs: null,
      });
    }
    const epoch = this.devices.get(deviceId).hardwareEpoch ?? "hw-1";
    if (!this.tracksByDevice.has(deviceId)) this.tracksByDevice.set(deviceId, new Map());
    const logs = this.tracksByDevice.get(deviceId);
    if (!logs.has(epoch)) logs.set(epoch, new TrackLog(deviceId, epoch));
    const log = logs.get(epoch);

    const obsAt = parseTime(record.observedAt);
    const shiftId = this.shiftIdForDevice(deviceId, obsAt);
    const { point } = log.ingest(record, { shiftId });

    const gwId = record.gatewayId ?? record.payload?.gatewayId;
    if (gwId) {
      const gw = this.registerGatewayIfMissing(gwId);
      gw.lastSeenAt = Math.max(gw.lastSeenAt ?? 0, obsAt ?? this.nowMs);
      this.updateContact(deviceId, gwId, obsAt);
    }
    for (const copy of point.copies) {
      if (copy.gatewayId) {
        const gw = this.gateways.get(copy.gatewayId);
        if (gw) gw.lastSeenAt = Math.max(gw.lastSeenAt ?? 0, copy.observedAt ?? 0);
      }
    }

    this.evaluateDualVisibility(deviceId);

    if (point.conflicts.length) {
      this.openItem({
        id: `item:track-conflict:${deviceId}`,
        kind: "track-conflict",
        code: "track-identity-conflict",
        severity: "warning",
        deviceId,
        title: `轨迹身份冲突：${deviceId}`,
        detail: point.conflicts.join("；"),
        openedAt: this.now(),
      });
    }
    return { sequence: point.sequence, copies: point.copies.length, created: true };
  }

  // ---------------------------------------------------------------- 配置同步

  findRelease(record) {
    const p = record.payload ?? {};
    if (p.configId && p.version) {
      const direct = this.releases.get(`${p.configId}@${p.version}`);
      if (direct) return direct;
    }
    if (p.policyId && p.version) {
      for (const rel of this.releases.values()) {
        if (rel.policyId === p.policyId && rel.version === p.version) return rel;
      }
    }
    for (const rel of this.releases.values()) {
      if (rel.version === p.version) return rel;
    }
    return null;
  }

  publishRelease(rel) {
    rel.pushed = true;
    rel.pushedAt = this.nowMs;
    const targets = rel.targets?.length ? [...rel.targets] : [...this.devices.keys()];
    const cmdId = `cmd-cfg-${rel.configId}-${rel.version}`;
    this.commands.push({
      id: cmdId,
      kind: "config_push",
      configId: rel.configId,
      version: rel.version,
      revision: rel.revision ?? null,
      issuedAt: rel.issuedAtMs,
      sentAt: this.nowMs,
      targets,
      gatewayIds: [...this.gateways.keys()],
      status: "sent",
      receipts: [],
    });
    for (const deviceId of targets) {
      this.openItem({
        id: `item:config-pending:${deviceId}:${rel.configId}@${rel.version}`,
        kind: "config-pending",
        code: "config-pending",
        severity: "blocking",
        deviceId,
        shiftId: this.shiftIdForDevice(deviceId),
        ref: cmdId,
        title: `安全配置 ${rel.version} 尚未在终端生效`,
        detail: `后台已于 ${fmtClock(rel.issuedAtMs)} 发布；必须收到终端 applied 回执（或调度人工确认）后才作为判警依据`,
        configId: rel.configId,
        version: rel.version,
        openedAt: this.now(),
      });
    }
    this.audit(
      this.now(),
      "安全配置发布",
      `${rel.configId} ${rel.version}（revision ${rel.revision ?? "-"}）→ ${targets.length} 台终端`,
      { zones: rel.zones ?? [], note: rel.note ?? null },
    );
  }

  /** 实时模式下安全部门通过 API 发布新禁行区版本。 */
  publishConfigRelease(input) {
    const configId = input.configId ?? "cfg-live-safety";
    const version = input.version ?? `v${Date.now()}`;
    const revision = input.revision ?? (this.releases.size + 1);
    const issuedAt = parseTime(input.issuedAt) ?? Date.now();
    const rel = {
      configId,
      version,
      revision,
      kind: "restricted_zones",
      issuedAt: toIso(issuedAt),
      issuedAtMs: issuedAt,
      zones: input.zones ?? [],
      targets: input.targets ?? [...this.devices.keys()],
      note: input.note ?? null,
      pushed: false,
      pushedAt: null,
    };
    this.releases.set(`${configId}@${version}`, rel);
    this.tick(issuedAt);
    return rel;
  }

  handleConfigAck(record) {
    const payload = record.payload ?? {};
    const deviceId = record.deviceId;
    const rel = this.findRelease(record);
    const configId = payload.configId ?? rel?.configId ?? "unknown";
    const version = payload.version ?? payload.policyVersion ?? rel?.version ?? "unknown";
    const revision = payload.revision ?? rel?.revision ?? null;
    const result = payload.result ?? "applied";
    const obsAt = parseTime(record.observedAt) ?? this.nowMs;
    const gwId = record.gatewayId ?? payload.gatewayId ?? null;

    const pushCmd = payload.commandId
      ? this.commands.find((c) => c.id === payload.commandId)
      : this.commands
          .filter((c) => c.kind === "config_push" && c.version === version)
          .at(-1);
    if (pushCmd) {
      pushCmd.receipts.push({
        eventId: record.eventId,
        at: obsAt,
        receivedAt: parseTime(record.receivedAt),
        result,
        viaGateway: gwId ?? record.payload?.forwardedBy ?? null,
      });
      if (result === "applied") pushCmd.status = "acked";
    }

    if (result === "applied" || result === "active") {
      const appliedAt = parseTime(payload.appliedAt) ?? obsAt;
      const timeline = this.configTimeline.get(deviceId) ?? [];
      let entry = timeline.find((e) => e.configId === configId && e.version === version);
      if (!entry) {
        entry = {
          configId,
          version,
          revision,
          appliedAt,
          ackEventIds: [record.eventId],
          viaGatewayIds: gwId ? [gwId] : [],
          forwardedBy: payload.forwardedBy ?? null,
          receivedAt: parseTime(record.receivedAt),
          result: "applied",
        };
        timeline.push(entry);
        timeline.sort((a, b) => a.appliedAt - b.appliedAt || (a.revision ?? 0) - (b.revision ?? 0));
        this.configTimeline.set(deviceId, timeline);
      } else {
        if (!entry.ackEventIds.includes(record.eventId)) entry.ackEventIds.push(record.eventId);
        if (gwId && !entry.viaGatewayIds.includes(gwId)) entry.viaGatewayIds.push(gwId);
        entry.appliedAt = Math.min(entry.appliedAt, appliedAt);
      }
      this.resolveItem(`item:config-pending:${deviceId}:${configId}@${version}`, {
        by: `terminal-applied:${record.eventId}`,
        at: this.nowMs,
        note: `终端回执 ${version} 已应用（设备时间 ${fmtClock(appliedAt)}）`,
      });
      this.audit(obsAt, "配置生效回执", `${deviceId} 实际应用 ${configId}@${version}`, {
        ackEventId: record.eventId,
        viaGateway: gwId ?? payload.forwardedBy ?? null,
        late: (parseTime(record.receivedAt) ?? 0) - obsAt > 60_000,
      });
      return { effective: true, version };
    }

    if (result === "rejected" || result === "failed") {
      this.openItem({
        id: `item:config-rejected:${deviceId}:${configId}@${version}`,
        kind: "config-rejected",
        code: "config-rejected",
        severity: "blocking",
        deviceId,
        shiftId: this.shiftIdForDevice(deviceId),
        title: `配置 ${version} 被终端拒绝`,
        detail: payload.reason ?? "终端回执 result=rejected",
        configId,
        version,
        openedAt: this.now(),
      });
      this.audit(obsAt, "配置被拒绝", `${deviceId} ${version}：${payload.reason ?? ""}`);
      return { effective: false, rejected: true };
    }

    // received / observed：终端收到但没有 applied 证据 —— 计划版本不得冒充生效
    const pending = this.items.get(`item:config-pending:${deviceId}:${configId}@${version}`);
    if (pending?.status === "open") {
      pending.detail = `终端已回 ${result}，但尚无 applied 证据；${version} 仍未生效`;
    }
    this.audit(obsAt, "配置仅接收未生效", `${deviceId} ${version} result=${result}`);
    return { effective: false, receivedOnly: true };
  }

  effectiveConfigAt(deviceId, at = this.now()) {
    const timeline = this.configTimeline.get(deviceId) ?? [];
    const applicable = timeline
      .filter((e) => e.result === "applied" && e.appliedAt <= at)
      .sort((a, b) => b.appliedAt - a.appliedAt || (b.revision ?? 0) - (a.revision ?? 0));
    return applicable[0] ?? null;
  }

  latestPlannedForDevice(deviceId) {
    const candidates = [...this.releases.values()].filter((r) => {
      const targets = r.targets?.length ? r.targets : [...this.devices.keys()];
      return targets.includes(deviceId);
    });
    candidates.sort((a, b) => (b.issuedAtMs ?? 0) - (a.issuedAtMs ?? 0) || (b.revision ?? 0) - (a.revision ?? 0));
    return candidates[0] ?? null;
  }

  // ---------------------------------------------------------------- 接管状态机

  addTimeline(h, at, type, detail = null) {
    h.timeline.push({ at: at ?? this.now(), type, detail });
  }

  probeSatisfied(h, now = this.now()) {
    const reports = h.probe.reports.filter((r) => r.at != null).sort((a, b) => a.at - b.at);
    if (reports.length < this.sim.probeMinReports) return false;
    const firstAt = reports[0].at;
    const lastReport = reports[reports.length - 1];
    if (lastReport.at - firstAt < this.sim.probeSpanMs) return false;
    if (now != null && now - lastReport.at > this.sim.probeFreshMs) return false;
    return true;
  }

  requestTakeover(input) {
    const { deviceId, toGatewayId, reason = null, by = "调度员", handoverId = null, at = null } = input;
    const when = at ?? this.now();
    const device = this.devices.get(deviceId);
    if (!device) throw new Error(`未知终端设备：${deviceId}`);
    const to = this.gateways.get(toGatewayId);
    if (!to) throw new Error(`未知目标网关：${toGatewayId}`);
    const active = this.activeHandoverForDevice(deviceId);
    if (active) throw new Error(`设备 ${deviceId} 已有进行中的接管 ${active.id}`);
    const from = this.responsibleFor(deviceId, when);
    if (!from) throw new Error(`设备 ${deviceId} 没有当前负责网关`);
    if (from === toGatewayId) throw new Error(`目标网关 ${toGatewayId} 已是当前负责网关`);

    this.handoverSeq += 1;
    const id = handoverId ?? `HO-${slug(deviceId)}-${this.handoverSeq}`;
    if (this.handovers.has(id)) throw new Error(`接管单 id 已存在：${id}`);

    const h = {
      id,
      deviceId,
      shiftId: this.shiftIdForDevice(deviceId, when),
      fromGatewayId: from,
      toGatewayId,
      status: "active", // active | committed | withdrawn
      phase: "probe", // probe | drain | committed
      requestedAt: when,
      requestedBy: by,
      reason,
      probe: { reports: [], satisfiedAt: null },
      drain: {
        commandId: null,
        startedAt: null,
        deadlineAt: null,
        completeAt: null,
        completeEventId: null,
        oldOfflineAt: null,
        cacheStats: null,
      },
      commit: null,
      withdrawnAt: null,
      withdrawnBy: null,
      timeline: [],
    };
    this.handovers.set(id, h);
    if (!this.handoversByDevice.has(deviceId)) this.handoversByDevice.set(deviceId, []);
    this.handoversByDevice.get(deviceId).push(id);

    this.addTimeline(h, when, "接管发起", `申请人 ${by}；${from} → ${toGatewayId}${reason ? `；原因：${reason}` : ""}`);
    this.openItem({
      id: `item:handover-active:${id}`,
      kind: "handover-active",
      code: "handover-in-progress",
      severity: "blocking",
      deviceId,
      shiftId: h.shiftId,
      handoverId: id,
      title: `接管进行中：${from} → ${toGatewayId}`,
      detail: "需证明新区网关稳定联系，并给旧区网关排空缓存轨迹与回执的窗口",
      openedAt: when,
    });
    this.commands.push({
      id: `cmd-ho-begin-${id}`,
      kind: "handover_begin",
      handoverId: id,
      sentAt: when,
      gatewayIds: [from, toGatewayId],
      status: "sent",
      receipts: [],
    });
    this.audit(when, "接管发起", `${deviceId} ${from} → ${toGatewayId}（${id}）`, { by, reason });
    return h;
  }

  enterDraining(h, now) {
    if (h.phase !== "probe") return;
    h.phase = "drain";
    h.probe.satisfiedAt = now;
    h.drain.startedAt = now;
    h.drain.deadlineAt = now + this.sim.drainMaxMs;
    const cmdId = `cmd-drain-${h.id}`;
    h.drain.commandId = cmdId;
    this.commands.push({
      id: cmdId,
      kind: "handover_drain",
      handoverId: h.id,
      gatewayId: h.fromGatewayId,
      sentAt: now,
      deadlineAt: h.drain.deadlineAt,
      status: "sent",
      receipts: [],
    });
    this.addTimeline(
      h,
      now,
      "新区稳定联系已证明，进入排空窗口",
      `目标网关 ${h.toGatewayId} 证据 ${h.probe.reports.length} 条；要求旧网关 ${h.fromGatewayId} 上传缓存与回执，截止 ${fmtClock(h.drain.deadlineAt)}`,
    );
    this.audit(now, "接管进入排空", `${h.id}：probe 满足，drain 命令发往 ${h.fromGatewayId}`);
  }

  commitHandover(h, reason, now = this.now(), extra = {}) {
    if (h.status === "committed") return h;
    const when = now ?? this.now();
    h.status = "committed";
    h.phase = "committed";
    h.commit = {
      at: when,
      reason,
      by: extra.by ?? (reason === "operator-manual" ? extra.by ?? "调度员" : "system"),
      note: extra.note ?? null,
      // 探针证明以“是否曾达到稳定联系标准”为准；提交时刻距末次报告较久不推翻历史证明
      probeProven: extra.probeProven ?? (h.probe.satisfiedAt !== null || this.probeSatisfied(h, when)),
    };
    this.addTimeline(
      h,
      when,
      `接管提交：${COMMIT_REASON_LABEL[reason] ?? reason}`,
      `当前负责网关切换为 ${h.toGatewayId}；旧网关 ${h.fromGatewayId} 的迟到数据继续归并到本班次`,
    );
    this.resolveItem(`item:handover-active:${h.id}`, {
      by: `commit:${reason}`,
      at: when,
      note: COMMIT_REASON_LABEL[reason] ?? reason,
    });
    this.openItem({
      id: `item:late-collection:${h.id}`,
      kind: "late-collection",
      code: "late-collection-open",
      severity: "blocking",
      deviceId: h.deviceId,
      shiftId: h.shiftId,
      handoverId: h.id,
      title: `旧网关迟到数据待归并：${h.fromGatewayId}`,
      detail: "排空回执或迟到轨迹到达后自动闭合；超过收集窗口自动关闭，不永久阻塞新车次",
      openedAt: when,
    });
    this.commands.push({
      id: `cmd-ho-commit-${h.id}`,
      kind: "handover_commit",
      handoverId: h.id,
      sentAt: when,
      gatewayIds: [h.fromGatewayId, h.toGatewayId],
      status: "sent",
      receipts: [],
    });
    this.resolveItem(`item:dual-visibility:${h.deviceId}`, {
      by: `handover-committed:${h.id}`,
      at: when,
    });
    this.resolveItem(`item:handover-requested:${h.deviceId}`, {
      by: `handover-committed:${h.id}`,
      at: when,
    });
    this.audit(when, "接管提交", `${h.id} → 负责网关 ${h.toGatewayId}（${reason}）`, {
      probeProven: h.commit.probeProven,
    });
    return h;
  }

  withdrawHandover(input) {
    const { handoverId = null, deviceId = null, by = "调度员", reason = "调度员撤回", at = null } = input;
    const when = at ?? this.now();
    let h = handoverId ? this.handovers.get(handoverId) : null;
    if (!h && deviceId) h = this.activeHandoverForDevice(deviceId);
    if (!h) throw new Error("未找到可撤回的进行中接管");
    if (h.status !== "active") {
      throw new Error(`接管 ${h.id} 已结束（${h.status}）；已提交的接管请发起新的接管回退`);
    }
    h.status = "withdrawn";
    h.withdrawnAt = when;
    h.withdrawnBy = by;
    this.addTimeline(h, when, "接管撤回", `${by}：${reason}；负责网关保持 ${h.fromGatewayId}`);
    this.resolveItem(`item:handover-active:${h.id}`, {
      by: `operator-withdraw:${by}`,
      at: when,
      note: reason,
      disposition: "dismissed",
    });
    this.commands.push({
      id: `cmd-ho-cancel-${h.id}`,
      kind: "handover_cancel",
      handoverId: h.id,
      sentAt: when,
      gatewayIds: [h.fromGatewayId, h.toGatewayId],
      status: "sent",
      receipts: [],
    });
    this.audit(when, "接管撤回", `${h.id} by ${by}`);
    return h;
  }

  manualConfirmHandover(input) {
    const { handoverId = null, deviceId = null, by = "调度员", note = "人工确认接管", at = null } = input;
    const when = at ?? this.now();
    let h = handoverId ? this.handovers.get(handoverId) : null;
    if (!h && deviceId) h = this.activeHandoverForDevice(deviceId);
    if (!h) throw new Error("未找到可确认的进行中接管");
    if (h.status !== "active") throw new Error(`接管 ${h.id} 已结束（${h.status}）`);
    const probeProven = h.probe.satisfiedAt !== null || this.probeSatisfied(h, when);
    return this.commitHandover(h, "operator-manual", when, { by, note, probeProven });
  }

  handleDrainCompleteEvent(record) {
    const payload = record.payload ?? {};
    const hId = payload.handoverId;
    const cmdId = payload.commandId;
    let h = hId ? this.handovers.get(hId) : null;
    if (!h && record.deviceId) h = this.latestHandoverForDevice(record.deviceId);
    const cmd = cmdId ? this.commands.find((c) => c.id === cmdId) : null;
    if (cmd) {
      cmd.receipts.push({
        eventId: record.eventId,
        at: parseTime(record.observedAt),
        receivedAt: parseTime(record.receivedAt),
        result: payload.result ?? "drained",
      });
      cmd.status = "acked";
    }
    if (h) {
      this.markDrainComplete(h, {
        at: parseTime(record.observedAt) ?? this.nowMs,
        eventId: record.eventId,
        result: payload.result ?? "drained",
        cacheStats: payload.cacheStats ?? null,
      });
    }
    return { handoverId: h?.id ?? null };
  }

  handleCommandReceipt(record) {
    const payload = record.payload ?? {};
    const cmd = payload.commandId ? this.commands.find((c) => c.id === payload.commandId) : null;
    const result = payload.result ?? "ok";
    const at = parseTime(record.observedAt) ?? this.nowMs;
    if (cmd) {
      cmd.receipts.push({
        eventId: record.eventId,
        at,
        receivedAt: parseTime(record.receivedAt),
        result,
        detail: payload.detail ?? null,
      });
      cmd.status = result === "failed" ? "failed" : "acked";
    }
    const drainComplete =
      payload.drainComplete === true || result === "complete" || result === "drained";
    if (cmd?.kind === "handover_drain" || drainComplete) {
      const h = this.handovers.get(payload.handoverId ?? cmd?.handoverId) ??
        (record.deviceId ? this.latestHandoverForDevice(record.deviceId) : null);
      if (h) {
        this.markDrainComplete(h, {
          at,
          eventId: record.eventId,
          result,
          cacheStats: payload.cacheStats ?? null,
        });
      }
    }
    if (result === "failed") {
      this.openItem({
        id: `item:receipt-failed:${record.eventId}`,
        kind: "receipt-failed",
        code: "receipt-failed",
        severity: "blocking",
        deviceId: record.deviceId,
        handoverId: cmd?.handoverId ?? payload.handoverId ?? null,
        title: `命令回执失败：${cmd?.kind ?? payload.commandId ?? record.type}`,
        detail: payload.detail ?? payload.reason ?? result,
        openedAt: this.now(),
      });
    }
    this.audit(at, "命令回执", `${cmd?.id ?? payload.commandId ?? record.eventId} → ${result}`);
    return { commandId: cmd?.id ?? null, result };
  }

  markDrainComplete(h, info) {
    if (h.drain.completeAt === null) {
      h.drain.completeAt = info.at;
      h.drain.completeEventId = info.eventId;
      h.drain.cacheStats = info.cacheStats ?? null;
      this.addTimeline(h, info.at, `旧网关排空回执到达（${info.result}）`, info.cacheStats ? JSON.stringify(info.cacheStats) : null);
    }
    if (h.status === "active" && h.phase === "drain") {
      this.commitHandover(h, "drain-complete", this.nowMs);
    } else if (h.status === "committed") {
      this.resolveItem(`item:late-collection:${h.id}`, {
        by: `drain-receipt:${info.eventId}`,
        at: this.nowMs,
        note: "旧网关缓存轨迹与命令回执已交齐，迟到归并完成",
      });
    }
  }

  latestHandoverForDevice(deviceId) {
    const ids = this.handoversByDevice.get(deviceId) ?? [];
    return ids.length ? this.handovers.get(ids[ids.length - 1]) : null;
  }

  handleDeviceHandoverRequest(record) {
    const payload = record.payload ?? {};
    const at = parseTime(record.observedAt) ?? this.nowMs;
    this.openItem({
      id: `item:handover-requested:${record.deviceId}`,
      kind: "handover-requested",
      code: "device-handover-requested",
      severity: "info",
      deviceId: record.deviceId,
      title: "终端请求网关接管",
      detail: payload.reason ?? payload.strongestGateway ?? "终端上报交接请求，等待调度发起",
      openedAt: this.now(),
    });
    this.audit(at, "终端交接请求", `${record.deviceId}：${payload.reason ?? ""}`);
    return { requested: true };
  }

  handleShiftClosed(record) {
    const at = parseTime(record.observedAt) ?? this.nowMs;
    const shift = this.shiftForDevice(record.deviceId, null) ??
      (this.vehicleForDevice(record.deviceId)
        ? this.shifts.get(this.vehicleForDevice(record.deviceId).shiftRuntimeId)
        : null);
    if (shift) shift.closedAt = at;
    this.audit(at, "班次关闭上报", `${record.deviceId}：${record.payload?.state ?? "reported"}`);
    return { closed: true };
  }

  handleOperatorAction(record) {
    const p = record.payload ?? {};
    const action = p.action;
    const at = parseTime(record.receivedAt) ?? this.nowMs;
    const base = { by: p.by ?? "调度员", at };
    switch (action) {
      case "request_takeover":
        return this.requestTakeover({
          ...base,
          deviceId: record.deviceId ?? p.deviceId,
          toGatewayId: p.toGatewayId ?? p.gatewayId,
          handoverId: p.handoverId ?? null,
          reason: p.reason ?? null,
        });
      case "withdraw":
        return this.withdrawHandover({
          ...base,
          deviceId: record.deviceId ?? p.deviceId ?? null,
          handoverId: p.handoverId ?? null,
          reason: p.reason ?? "调度员撤回",
        });
      case "manual_confirm":
        return this.manualConfirmHandover({
          ...base,
          deviceId: record.deviceId ?? p.deviceId ?? null,
          handoverId: p.handoverId ?? null,
          note: p.note ?? "调度员人工确认接管",
        });
      case "ack_alarm":
        return this.ackAlarm({ alarmId: p.alarmId, by: base.by, note: p.note ?? null, at });
      case "resolve_item":
      case "close_item":
        return this.resolveItem(p.itemId, {
          by: `operator:${base.by}`,
          at,
          note: p.note ?? p.disposition ?? "调度员确认关闭",
          disposition: p.disposition ?? "resolved",
        });
      case "waive_config":
        return this.resolveItem(p.itemId ?? `item:config-pending:${record.deviceId}:${p.configId}@${p.version}`, {
          by: `operator-waiver:${base.by}`,
          at,
          note: p.note ?? "调度员人工接受配置未生效风险",
          disposition: "waived",
        });
      default:
        throw new Error(`未知 operator_action：${action}`);
    }
  }

  ackAlarm({ alarmId, by = "调度员", note = null, at = null }) {
    const alarm = this.alarms.get(alarmId);
    if (!alarm) throw new Error(`告警不存在：${alarmId}`);
    const when = at ?? this.now();
    if (alarm.status !== "acknowledged") {
      alarm.status = "acknowledged";
      alarm.acknowledgedAt = when;
      alarm.ackBy = by;
      alarm.ackNote = note;
      this.resolveItem(`item:boundary-alarm:${alarmId}`, {
        by: `operator-ack:${by}`,
        at: when,
        note,
      });
      this.audit(when, "告警人工确认", `${alarmId} by ${by}`, note);
    }
    return alarm;
  }

  // ---------------------------------------------------------------- 告警裁决

  handoverAt(deviceId, t) {
    for (const hId of this.handoversByDevice.get(deviceId) ?? []) {
      const h = this.handovers.get(hId);
      if (!h || h.requestedAt == null) continue;
      const end = h.commit?.at ?? h.withdrawnAt ?? Infinity;
      if (t >= h.requestedAt && t <= end) return h.id;
    }
    return null;
  }

  reconcileAlarms(trigger = "ingest") {
    for (const [deviceId, logs] of this.tracksByDevice) {
      const timeline = this.configTimeline.get(deviceId) ?? [];
      const applied = timeline
        .filter((e) => e.result === "applied")
        .sort((a, b) => a.appliedAt - b.appliedAt);

      for (const log of logs.values()) {
        const points = log.sortedPoints().filter((p) => p.x !== null && p.y !== null);
        // key -> 当前未闭合 episode
        const openEpisodes = new Map();

        for (const p of points) {
          const basis = [...applied]
            .reverse()
            .find((e) => e.appliedAt <= (p.observedAt ?? Infinity));
          if (!basis) continue; // 尚无任何已生效配置：不产生禁行告警
          const rel = this.releases.get(`${basis.configId}@${basis.version}`);
          const zoneIds = rel?.zones ?? [];
          for (const zoneId of zoneIds) {
            const zone = this.zones.get(zoneId);
            if (!zone?.polygon) continue;
            if (!pointInPolygon({ x: p.x, y: p.y }, zone.polygon)) {
              openEpisodes.delete(`${basis.version}|${zoneId}`);
              continue;
            }
            const key = `${basis.version}|${zoneId}`;
            const existing = openEpisodes.get(key);
            const contiguous =
              existing &&
              p.sequence !== null &&
              existing.endSequence !== null &&
              p.sequence === existing.endSequence + 1;
            if (existing && contiguous) {
              existing.endSequence = p.sequence;
              existing.endAt = p.observedAt;
              existing.pointSequences.push(p.sequence);
            } else {
              const episode = {
                deviceId,
                configId: basis.configId,
                version: basis.version,
                revision: basis.revision,
                zoneId,
                startSequence: p.sequence,
                endSequence: p.sequence,
                startAt: p.observedAt,
                endAt: p.observedAt,
                entry: { x: p.x, y: p.y },
                pointSequences: [p.sequence],
                basisAppliedAt: basis.appliedAt,
              };
              openEpisodes.set(key, episode);
              this.upsertAlarm(episode, trigger);
            }
            // 已存在 episode 的范围扩展也要回写告警
            if (existing && contiguous) {
              const alarmId = `ALM:${deviceId}:${basis.version}:${zoneId}:s${existing.startSequence}`;
              const alarm = this.alarms.get(alarmId);
              if (alarm) {
                alarm.endSequence = existing.endSequence;
                alarm.endAt = existing.endAt;
                alarm.pointSequences = [...existing.pointSequences];
              }
            }
          }
        }
      }
    }
  }

  upsertAlarm(ep, trigger) {
    const alarmId = `ALM:${ep.deviceId}:${ep.version}:${ep.zoneId}:s${ep.startSequence}`;
    const zone = this.zones.get(ep.zoneId);
    const shiftId = this.shiftIdForDevice(ep.deviceId, ep.startAt);
    const handoverId = this.handoverAt(ep.deviceId, ep.startAt);
    let alarm = this.alarms.get(alarmId);
    if (!alarm) {
      const lateBasis = ep.basisAppliedAt > (ep.startAt ?? 0);
      alarm = {
        id: alarmId,
        kind: "restricted_zone_entry",
        status: "open",
        deviceId: ep.deviceId,
        shiftId,
        handoverId,
        configId: ep.configId,
        basisVersion: ep.version,
        basisRevision: ep.revision,
        basisAppliedAt: ep.basisAppliedAt,
        zoneId: ep.zoneId,
        zoneName: zone?.name ?? ep.zoneId,
        startSequence: ep.startSequence,
        endSequence: ep.endSequence,
        pointSequences: [...ep.pointSequences],
        startAt: ep.startAt,
        endAt: ep.endAt,
        entryPosition: ep.entry,
        detection: trigger === "config-ack" || lateBasis ? "late-reconciliation" : "live",
        detectedAt: this.nowMs,
        acknowledgedAt: null,
        ackBy: null,
        ackNote: null,
      };
      this.alarms.set(alarmId, alarm);
      this.openItem({
        id: `item:boundary-alarm:${alarmId}`,
        kind: "boundary-alarm",
        code: "boundary-alarm-unack",
        severity: "blocking",
        deviceId: ep.deviceId,
        shiftId,
        handoverId,
        ref: alarmId,
        title: `越界告警：${zone?.name ?? ep.zoneId}（按实际生效配置 ${ep.version}）`,
        detail: `轨迹序号 ${ep.startSequence}–${ep.endSequence} 进入禁行区；${alarm.detection === "late-reconciliation" ? "由迟到配置回执补判" : "实时裁决"}`,
        openedAt: this.now(),
      });
      this.audit(
        this.now(),
        "越界告警",
        `${ep.deviceId} 进入 ${ep.zoneId}，依据实际生效 ${ep.version}（${alarm.detection}）`,
        { alarmId },
      );
    }
    return alarm;
  }

  // ---------------------------------------------------------------- 接单结论

  evaluateVehicle(vehicleId, atMs = null) {
    const v = this.vehicles.get(vehicleId);
    if (!v) throw new Error(`未知车辆：${vehicleId}`);
    const at = atMs ?? this.now();
    const shift = this.shifts.get(v.shiftRuntimeId);
    const reasons = [];
    const warnings = [];

    let shiftState = "active";
    if (shift.closedAt && at >= shift.closedAt) shiftState = "closed";
    else if (shift.startsAtMs !== null && at < shift.startsAtMs) shiftState = "not-started";
    else if (shift.endsAtMs !== null && at > shift.endsAtMs) shiftState = "expired";
    if (shiftState !== "active") {
      reasons.push({
        code: `shift-${shiftState}`,
        severity: "blocking",
        message:
          shiftState === "not-started"
            ? `班次 ${shift.shiftId} 尚未开始（${fmtClock(shift.startsAtMs)}）`
            : shiftState === "expired"
              ? `班次 ${shift.shiftId} 已结束（${fmtClock(shift.endsAtMs)}）`
              : `班次 ${shift.shiftId} 已上报关闭`,
      });
    }

    const d = v.driver;
    if (d.validFromMs !== null && at < d.validFromMs) {
      reasons.push({ code: "driver-validity-not-started", severity: "blocking", message: `驾驶人 ${d.name} 的授权尚未生效` });
    }
    if (d.validToMs !== null && at > d.validToMs) {
      reasons.push({
        code: "driver-validity-expired",
        severity: "blocking",
        message: `驾驶人 ${d.name} 的授权有效期已于 ${fmtClock(d.validToMs)} 结束（设备身份不变，但本次驾驶授权独立失效）`,
      });
    }

    for (const grant of v.allowedZones) {
      if (grant.validFromMs !== null && at < grant.validFromMs) {
        reasons.push({ code: "allowed-zone-not-started", severity: "blocking", message: `允许区域 ${grant.zoneId} 授权尚未生效` });
      }
      if (grant.validToMs !== null && at > grant.validToMs) {
        reasons.push({ code: "allowed-zone-expired", severity: "blocking", message: `允许区域 ${grant.zoneId} 授权已于 ${fmtClock(grant.validToMs)} 到期` });
      }
    }

    const responsibleId = this.responsibleFor(v.deviceId, at);
    const gw = this.gateways.get(responsibleId);
    let gatewayReachable = false;
    if (!responsibleId) {
      reasons.push({ code: "no-responsible-gateway", severity: "blocking", message: "终端没有任何负责网关" });
    } else if (gw?.status === "offline") {
      reasons.push({
        code: "responsible-gateway-offline",
        severity: "blocking",
        message: `当前负责网关 ${responsibleId} 处于离线状态`,
      });
    } else if (!gw?.lastSeenAt) {
      reasons.push({ code: "gateway-contact-unknown", severity: "blocking", message: `负责网关 ${responsibleId} 尚无联系证据` });
    } else if (at - gw.lastSeenAt > this.sim.contactFreshMs) {
      reasons.push({
        code: "responsible-contact-stale",
        severity: "blocking",
        message: `负责网关 ${responsibleId} 最近联系已超过 ${Math.round(this.sim.contactFreshMs / 1000)}s`,
      });
    } else {
      gatewayReachable = true;
    }

    const timeline = this.configTimeline.get(v.deviceId) ?? [];
    const effective = this.effectiveConfigAt(v.deviceId, at);
    const latestPlanned = this.latestPlannedForDevice(v.deviceId);
    const configSynced =
      !latestPlanned || (effective?.configId === latestPlanned.configId && effective?.version === latestPlanned.version);
    if (latestPlanned && !configSynced) {
      warnings.push({
        code: "config-not-effective",
        message: `后台最新计划 ${latestPlanned.version}，终端实际生效 ${effective?.version ?? "无"}（计划版本不冒充生效）`,
      });
    }

    for (const item of this.items.values()) {
      if (item.deviceId !== v.deviceId || item.status !== "open" || item.severity !== "blocking") continue;
      if (item.shiftId && shift.shiftId && item.shiftId !== shift.shiftId) continue;
      if (reasons.some((r) => r.itemId === item.id)) continue;
      reasons.push({
        code: item.code,
        severity: "blocking",
        message: item.title,
        itemId: item.id,
        itemKind: item.kind,
      });
    }

    // 覆盖缺口为警告级（轨迹事实展示，不直接阻断；但缺口过大时提示调度）
    const coverage = this.deviceCoverage(v.deviceId);
    if (coverage && coverage.gaps.length > 0) {
      warnings.push({
        code: "trajectory-coverage-gaps",
        message: `轨迹覆盖存在 ${coverage.gaps.length} 段缺口 / ${coverage.missingSequences.length} 个缺失序号`,
      });
    }

    const eligible = reasons.length === 0;
    const decision = !eligible
      ? "hold"
      : shiftState === "active"
        ? "dispatchable"
        : shiftState;
    return {
      vehicleId: v.vehicleId,
      deviceId: v.deviceId,
      at,
      eligible,
      decision,
      reasons,
      warnings,
      checks: {
        shiftState,
        shiftId: shift.shiftId,
        driverValid: d.validFromMs == null || at >= d.validFromMs,
        driverValidTo: d.validToMs,
        allowedZoneCount: v.allowedZones.length,
        responsibleGatewayId: responsibleId,
        responsibleGatewayOnline: gw?.status === "online",
        gatewayReachable,
        effectiveConfig: effective ? { configId: effective.configId, version: effective.version, appliedAt: effective.appliedAt } : null,
        latestPlannedConfig: latestPlanned ? { configId: latestPlanned.configId, version: latestPlanned.version, issuedAt: latestPlanned.issuedAtMs } : null,
        configSynced,
        coverage: coverage ? { pointCount: coverage.pointCount, gapCount: coverage.gaps.length, missingSequences: coverage.missingSequences } : null,
      },
    };
  }

  deviceCoverage(deviceId) {
    const logs = this.tracksByDevice.get(deviceId);
    if (!logs || logs.size === 0) return null;
    const covs = [...logs.values()].map((log) => log.coverage(this.sim));
    // 单硬件代际场景取首个；多代际合并序号空间各自独立
    return covs.length === 1 ? covs[0] : covs;
  }

  naiveBaseline(deviceId) {
    const responsible = this.responsibleFor(deviceId);
    const logs = this.tracksByDevice.get(deviceId);
    if (!logs || !responsible) return null;
    const out = [];
    for (const log of logs.values()) {
      out.push(naiveLastGatewayCoverage(log, responsible));
    }
    return out;
  }

  coordinateRevisitReport(deviceId, eps = 5) {
    const logs = this.tracksByDevice.get(deviceId);
    if (!logs) return [];
    const all = [];
    for (const log of logs.values()) all.push(...log.sortedPoints());
    return coordinateOnlyDedupe(all, { coordinateEpsM: eps });
  }

  // ---------------------------------------------------------------- 快照

  serializePoint(p) {
    return {
      sequence: p.sequence,
      messageId: p.messageId,
      observedAt: p.observedAt,
      observedAtIso: p.observedAt ? toIso(p.observedAt) : null,
      x: p.x,
      y: p.y,
      speed: p.speed,
      shiftId: p.shiftId,
      conflicts: p.conflicts,
      gatewayIds: [...new Set(p.copies.map((c) => c.gatewayId).filter(Boolean))],
      dual: new Set(p.copies.map((c) => c.gatewayId).filter(Boolean)).size >= 2,
      copies: p.copies,
    };
  }

  handoverSnapshot(h) {
    return {
      ...h,
      requestedAtIso: h.requestedAt ? toIso(h.requestedAt) : null,
      timeline: [...h.timeline].sort((a, b) => (a.at ?? 0) - (b.at ?? 0)).map((t) => ({ ...t, atIso: t.at ? toIso(t.at) : null })),
      probe: {
        ...h.probe,
        reports: h.probe.reports.map((r) => ({ ...r, atIso: r.at ? toIso(r.at) : null })),
        satisfied: this.probeSatisfied(h, this.nowMs ?? h.commit?.at ?? h.requestedAt),
      },
      drain: {
        ...h.drain,
        startedAtIso: h.drain.startedAt ? toIso(h.drain.startedAt) : null,
        deadlineAtIso: h.drain.deadlineAt ? toIso(h.drain.deadlineAt) : null,
        completeAtIso: h.drain.completeAt ? toIso(h.drain.completeAt) : null,
        oldOfflineAtIso: h.drain.oldOfflineAt ? toIso(h.drain.oldOfflineAt) : null,
      },
      commit: h.commit ? { ...h.commit, atIso: toIso(h.commit.at) } : null,
      withdrawnAtIso: h.withdrawnAt ? toIso(h.withdrawnAt) : null,
      fromGatewayName: this.gateways.get(h.fromGatewayId)?.name ?? h.fromGatewayId,
      toGatewayName: this.gateways.get(h.toGatewayId)?.name ?? h.toGatewayId,
    };
  }

  snapshot() {
    const vehicles = [...this.vehicles.values()].map((v) => {
      let verdict = null;
      try {
        verdict = this.evaluateVehicle(v.vehicleId);
      } catch {
        verdict = null;
      }
      const coverage = this.deviceCoverage(v.deviceId);
      const latestHandover = this.latestHandoverForDevice(v.deviceId);
      const effective = this.effectiveConfigAt(v.deviceId);
      const planned = this.latestPlannedForDevice(v.deviceId);
      const openItems = [...this.items.values()].filter(
        (i) => i.deviceId === v.deviceId && i.status === "open",
      );
      return {
        vehicleId: v.vehicleId,
        plate: v.plate,
        fleetId: v.fleetId ?? null,
        deviceId: v.deviceId,
        hardwareEpoch: this.devices.get(v.deviceId)?.hardwareEpoch ?? null,
        vehicleKind: v.kind ?? "tractor",
        driver: v.driver,
        shift: this.shifts.get(v.shiftRuntimeId),
        allowedZones: v.allowedZones,
        initialGatewayId: v.initialGatewayId,
        responsibleGatewayId: this.responsibleFor(v.deviceId),
        responsibleGatewayName: this.gateways.get(this.responsibleFor(v.deviceId))?.name ?? null,
        effectiveConfig: effective
          ? { configId: effective.configId, version: effective.version, appliedAt: effective.appliedAt, ackEventIds: effective.ackEventIds }
          : null,
        latestPlannedConfig: planned
          ? { configId: planned.configId, version: planned.version, revision: planned.revision, issuedAt: planned.issuedAtMs }
          : null,
        coverage: coverage
          ? {
              pointCount: coverage.pointCount,
              copyCount: coverage.copyCount,
              sequenceMin: coverage.sequenceMin,
              sequenceMax: coverage.sequenceMax,
              missingSequences: coverage.missingSequences,
              gaps: coverage.gaps,
              dualSequences: coverage.dualSequences,
              dualCount: coverage.dualCount,
              gatewayCoverage: coverage.gatewayCoverage,
              pathLengthM: coverage.pathLengthM,
              conflicts: coverage.conflicts,
            }
          : null,
        latestHandoverId: latestHandover?.id ?? null,
        openItemCount: openItems.length,
        blockingItemCount: openItems.filter((i) => i.severity === "blocking").length,
        naiveBaseline: this.naiveBaseline(v.deviceId),
        coordinateRevisits: this.coordinateRevisitReport(v.deviceId),
        verdict,
      };
    });

    const tracks = {};
    for (const [deviceId, logs] of this.tracksByDevice) {
      tracks[deviceId] = [...logs.values()].map((log) => ({
        hardwareEpoch: log.hardwareEpoch,
        coverage: log.coverage(this.sim),
        points: log.sortedPoints().map((p) => this.serializePoint(p)),
      }));
    }

    return {
      generatedAt: new Date().toISOString(),
      serviceTime: this.nowMs,
      serviceTimeIso: this.nowMs ? toIso(this.nowMs) : null,
      mode: this.mode,
      packId: this.pack?.scenarioId ?? null,
      packTitle: this.pack?.title ?? null,
      packDescription: this.pack?.description ?? null,
      simulation: this.sim,
      gatewayColors: GATEWAY_COLORS,
      gateways: [...this.gateways.values()].map((g) => ({
        ...g,
        position: g.position,
        lastSeenAtIso: g.lastSeenAt ? toIso(g.lastSeenAt) : null,
      })),
      zones: [...this.zones.values()],
      devices: [...this.devices.values()],
      vehicles,
      configReleases: [...this.releases.values()].map((r) => ({
        ...r,
        issuedAtIso: r.issuedAt ? r.issuedAt : toIso(r.issuedAtMs),
        pushedAtIso: r.pushedAt ? toIso(r.pushedAt) : null,
      })),
      configTimeline: Object.fromEntries(this.configTimeline),
      handovers: [...this.handovers.values()].map((h) => this.handoverSnapshot(h)),
      alarms: [...this.alarms.values()].sort((a, b) => (a.startAt ?? 0) - (b.startAt ?? 0)),
      items: [...this.items.values()].sort((a, b) => (b.openedAt ?? 0) - (a.openedAt ?? 0)),
      commands: this.commands.slice(-80),
      audit: this.auditLog.slice(-150).reverse(),
      tracks,
      recordCount: this.records.length,
      ingestErrors: this.ingestErrors,
    };
  }
}
