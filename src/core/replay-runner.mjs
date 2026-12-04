import { PortService } from "./PortService.mjs";
import { validatePack, readPack } from "./scenario-loader.mjs";
import { runExpectations } from "./expectations.mjs";
import { parseTime, fmtClock } from "./util.mjs";

/**
 * 确定性回放运行器：按 stream 数组顺序（即脚本化接收入口顺序）逐条喂给
 * PortService，每条记录前把虚拟时钟推进到 receivedAt，记录处理后引擎内部
 * 再跑一次时间驱动状态机。runAll 结束后推进到 simulation.settleAt，
 * 让超时兜底（旧网关离线提交、迟到窗口关闭）有机会发生。
 *
 * 服务器的播放控件与 CLI 验证共用本类。
 */
export class ReplayRunner {
  constructor(pack, { validate = true } = {}) {
    this.pack = pack;
    if (validate) {
      const errors = validatePack(pack);
      if (errors.length) {
        const err = new Error(`场景包校验失败：\n - ${errors.join("\n - ")}`);
        err.validationErrors = errors;
        throw err;
      }
    }
    this.service = new PortService();
    this.service.mode = "replay";
    this.service.loadPack(pack);
    // 回放注入顺序以入口接收时间为准（稳定排序保留同时间戳的作者顺序）；
    // 记录内部的乱序由轨迹序号归并处理，与入口顺序无关。
    this.entries = [...(pack.stream ?? [])].sort(
      (a, b) => (parseTime(a.receivedAt) ?? 0) - (parseTime(b.receivedAt) ?? 0),
    );
    this.index = 0;
    this.cursor = parseTime(pack.simulation?.startTime) ?? null;
    this.playing = false;
    this.finished = false;
    this.startedAt = null;
    this.lastEntryAt = null;
  }

  get total() {
    return this.entries.length;
  }

  progress() {
    return {
      index: this.index,
      total: this.total,
      cursor: this.cursor,
      cursorIso: this.cursor ? new Date(this.cursor).toISOString() : null,
      playing: this.playing,
      finished: this.finished,
      lastEntryAt: this.lastEntryAt,
    };
  }

  /** 处理下一条脚本记录；返回该记录的处理结果。 */
  stepNext() {
    if (this.index >= this.entries.length) {
      this.finish();
      return { done: true };
    }
    const record = this.entries[this.index];
    const t = parseTime(record.receivedAt) ?? this.cursor ?? Date.now();
    this.cursor = this.cursor === null ? t : Math.max(this.cursor, t);
    if (this.startedAt === null) this.startedAt = this.cursor;
    this.lastEntryAt = t;
    this.index += 1;
    try {
      const out = this.service.ingest(record);
      return { done: false, record, out };
    } catch (err) {
      this.service.ingestErrors.push({ eventId: record.eventId, type: record.type, message: err.message });
      return { done: false, record, error: err.message };
    }
  }

  /** 推进虚拟时钟到 ms，并处理所有 receivedAt <= ms 的记录。 */
  pumpTo(ms) {
    this.cursor = Math.max(this.cursor ?? ms, ms);
    let processed = 0;
    while (this.index < this.entries.length) {
      const record = this.entries[this.index];
      const t = parseTime(record.receivedAt) ?? this.cursor;
      if (t > this.cursor) break;
      this.stepNext();
      processed += 1;
    }
    this.service.tick(this.cursor);
    if (this.index >= this.entries.length) this.finish();
    return processed;
  }

  finish() {
    if (this.finished) return;
    this.finished = true;
    this.playing = false;
    const settle = parseTime(this.pack.simulation?.settleAt);
    const last = this.lastEntryAt ?? this.cursor;
    const target = settle ?? (last !== null ? last + 300_000 : null);
    if (target !== null) {
      this.cursor = Math.max(this.cursor ?? target, target);
      this.service.tick(this.cursor);
    }
  }

  runAll() {
    while (this.index < this.entries.length) this.stepNext();
    this.finish();
    return this.verify();
  }

  verify() {
    const report = runExpectations(this.service, this.pack);
    return {
      scenarioId: this.pack.scenarioId,
      title: this.pack.title,
      ok: report.ok,
      ...report,
      serviceTime: this.service.nowMs,
      serviceTimeLabel: this.service.nowMs ? fmtClock(this.service.nowMs) : null,
      ingestErrors: this.service.ingestErrors,
    };
  }
}

/** 便捷函数：加载并完整回放一个场景包，返回 { runner, report }。 */
export function runPack(packPathOrPack) {
  const pack = typeof packPathOrPack === "string" ? readPack(packPathOrPack) : packPathOrPack;
  const runner = new ReplayRunner(pack);
  const report = runner.runAll();
  return { runner, report };
}

export function buildTextReport({ pack, report, service }) {
  const lines = [];
  const bar = "=".repeat(72);
  lines.push(bar);
  lines.push(`回放验证：${pack.title ?? pack.scenarioId}`);
  lines.push(`场景：${pack.scenarioId}    结论：${report.ok ? "✅ 全部期望通过" : "❌ 存在失败断言"}`);
  lines.push(bar);
  lines.push(`记录 ${service.records.length} 条；处理错误 ${service.ingestErrors.length} 个；虚拟时钟 ${report.serviceTimeLabel ?? "-"}`);
  if (service.ingestErrors.length) {
    for (const e of service.ingestErrors) lines.push(`  [INGEST-ERROR] ${e.eventId} ${e.type}: ${e.message}`);
  }

  lines.push("");
  lines.push("【车辆作业结论】");
  for (const v of pack.vehicles ?? []) {
    const at = parseTime(pack.simulation?.decisionAt);
    const verdict = service.evaluateVehicle(v.vehicleId, at ?? undefined);
    const icon = verdict.eligible ? "可接单" : "暂缓接单";
    lines.push(
      `  ${v.plate} ${v.deviceId}（驾驶人 ${v.driver?.name ?? "-"}）：${icon} [${verdict.decision}]`,
    );
    lines.push(
      `    负责网关=${verdict.checks.responsibleGatewayId}（在线=${verdict.checks.responsibleGatewayOnline}）；` +
        `实际配置=${verdict.checks.effectiveConfig?.version ?? "无"}；` +
        `计划版本=${verdict.checks.latestPlannedConfig?.version ?? "无"}；` +
        `轨迹点=${verdict.checks.coverage?.pointCount ?? 0}，缺口=${verdict.checks.coverage?.gapCount ?? 0}`,
    );
    for (const r of verdict.reasons) lines.push(`    ✗ ${r.code}: ${r.message}`);
    for (const w of verdict.warnings) lines.push(`    ! ${w.code}: ${w.message}`);
  }

  lines.push("");
  lines.push("【接管单】");
  for (const h of service.handovers.values()) {
    lines.push(
      `  ${h.id} ${h.fromGatewayId} → ${h.toGatewayId}：${h.status}/${h.phase}` +
        (h.commit ? `，提交原因=${h.commit.reason}，probe证明=${h.commit.probeProven}` : ""),
    );
    for (const t of h.timeline) lines.push(`    ${fmtClock(t.at)}  ${t.type}${t.detail ? ` — ${t.detail}` : ""}`);
  }

  lines.push("");
  lines.push("【轨迹归并对比】");
  for (const v of pack.vehicles ?? []) {
    const cov = service.deviceCoverage(v.deviceId);
    const covs = Array.isArray(cov) ? cov : [cov];
    for (const c of covs.filter(Boolean)) {
      lines.push(
        `  ${v.deviceId}(${c.hardwareEpoch})：规范点 ${c.pointCount}（原始副本 ${c.copyCount}），` +
          `序号区间 ${c.sequenceMin}..${c.sequenceMax}，缺失序号 [${c.missingSequences.join(",") || "无"}]，` +
          `双网关观测序号 [${c.dualSequences.join(",") || "无"}]，路径 ${c.pathLengthM}m`,
      );
      for (const g of c.gatewayCoverage) {
        lines.push(`      网关 ${g.gatewayId}：观测 ${g.pointCount} 点，序号 [${g.pointSequences.join(",")}]`);
      }
      for (const gap of c.gaps) {
        lines.push(
          `      缺口 ${gap.type}：${gap.fromSequence}→${gap.toSequence}` +
            (gap.missingCount ? `（缺 ${gap.missingCount} 个序号）` : "") +
            `，时长 ${Math.round((gap.durationMs ?? 0) / 1000)}s`,
        );
      }
    }
    const naive = service.naiveBaseline(v.deviceId) ?? [];
    for (const n of naive) {
      lines.push(
        `  朴素基线（只认负责网关 ${n.responsibleGatewayId}）：保留 ${n.keptPointCount}/${n.canonicalPointCount} 点，` +
          `丢失 ${n.lostCount} 点 [${n.lostSequences.join(",")}] —— 单网关强制归属会制造轨迹空洞`,
      );
    }
    const revisits = service.coordinateRevisitReport(v.deviceId);
    for (const r of revisits) {
      lines.push(
        `  坐标往返保留：(${r.x},${r.y}) 被 ${r.collapsedVisits} 个不同序号访问 [${r.sequences.join(",")}]，未被坐标去重折叠`,
      );
    }
  }

  lines.push("");
  lines.push("【告警与配置版本裁决】");
  for (const a of service.alarms.values()) {
    lines.push(
      `  ${a.id}：${a.zoneName} 依据实际生效 ${a.basisVersion}，序号 ${a.startSequence}–${a.endSequence}，` +
        `${a.detection}，状态=${a.status}${a.ackBy ? `，确认人=${a.ackBy}` : ""}`,
    );
  }
  for (const deviceId of new Set([...pack.vehicles.map((v) => v.deviceId)])) {
    const tl = service.configTimeline.get(deviceId) ?? [];
    lines.push(
      `  配置时间线 ${deviceId}：${tl.map((e) => `${e.version}@${fmtClock(e.appliedAt)}(${e.result})`).join(" → ") || "无 applied 记录"}`,
    );
  }

  lines.push("");
  lines.push("【未闭合事项】");
  const open = [...service.items.values()].filter((i) => i.status === "open");
  if (!open.length) lines.push("  无（全部闭合）");
  for (const i of open) lines.push(`  [${i.severity}] ${i.id} ${i.code} — ${i.title}`);

  lines.push("");
  lines.push("【期望断言】");
  for (const r of report.results) {
    lines.push(`  ${r.pass ? "PASS" : "FAIL"}  ${r.id}  ${r.desc}`);
    if (!r.pass) {
      lines.push(`         expected=${JSON.stringify(r.expected)} actual=${JSON.stringify(r.actual)}`);
      if (r.detail) lines.push(`         detail=${JSON.stringify(r.detail)}`);
    }
  }
  lines.push(bar);
  return lines.join("\n");
}
