import { normalizePosition, distance } from "./util.mjs";

/**
 * 轨迹归并器。
 *
 * 身份规则（关键）：
 *  - 轨迹点的规范身份是 (deviceId, hardwareEpoch, sequence)；sequence 是终端产生的
 *    轨迹包递增序号，不按坐标/时间去重。同一坐标在不同序号上的两次到达是真实往返。
 *  - messageId 标识设备原始消息；同一 messageId 经多个网关转发会产生多条接收记录，
 *    它们合并为同一个规范点，并在 copies 中保留全部链路溯源。
 *  - eventId 标识一条接收入口记录，用于入口幂等；不同 eventId 即使同 messageId
 *    也必须作为副本保留。
 */

const POSITION_EPS_M = 2; // 同一序号副本坐标分歧超过 2m 记为冲突

export class TrackLog {
  constructor(deviceId, hardwareEpoch) {
    this.deviceId = deviceId;
    this.hardwareEpoch = hardwareEpoch;
    /** @type {Map<number|string, CanonicalPoint>} */
    this.points = new Map();
    this.copyRecords = 0;
  }

  /**
   * 合并一条 track_packet 接收记录。
   * @returns {{point: CanonicalPoint, created: boolean, conflict?: string}}
   */
  ingest(record, ctx = {}) {
    const seq = record.sequence;
    const identityKey =
      seq === undefined || seq === null ? `msg:${record.messageId ?? record.eventId}` : seq;
    const pos = normalizePosition(record.payload?.position ?? record.payload);
    const observedAt = Date.parse(record.observedAt);
    const receivedAt = Date.parse(record.receivedAt);
    const gatewayId =
      record.gatewayId ?? record.payload?.gatewayId ?? record.payload?.forwardedByGateway ?? null;

    const copy = {
      eventId: record.eventId,
      messageId: record.messageId ?? null,
      receivedAt: Number.isFinite(receivedAt) ? receivedAt : null,
      observedAt: Number.isFinite(observedAt) ? observedAt : null,
      gatewayId,
      forwardedBy: record.payload?.forwardedBy ?? null,
      batchId:
        record.payload?.cacheBatch?.batchId ?? record.payload?.batchId ?? null,
      partialCache: Boolean(record.payload?.cacheBatch?.partial),
      rssi: record.payload?.rssi ?? null,
    };
    this.copyRecords += 1;

    let point = this.points.get(identityKey);
    let created = false;
    if (!point) {
      point = {
        key: identityKey,
        sequence: typeof seq === "number" ? seq : null,
        messageId: record.messageId ?? null,
        observedAt: Number.isFinite(observedAt) ? observedAt : null,
        x: pos?.x ?? null,
        y: pos?.y ?? null,
        speed: record.payload?.speed ?? null,
        raw: record.payload ?? {},
        copies: [],
        shiftId: ctx.shiftId ?? null,
        conflicts: [],
      };
      this.points.set(identityKey, point);
      created = true;
    }

    // 副本溯源按 eventId 去重（同一入口记录重放）
    if (!point.copies.some((c) => c.eventId === copy.eventId)) {
      point.copies.push(copy);
    }

    // 身份一致性核对：同序号不应对应不同原始 messageId
    if (record.messageId && point.messageId && record.messageId !== point.messageId) {
      const note = `sequence ${seq} 对应多个 messageId：${point.messageId} / ${record.messageId}`;
      if (!point.conflicts.includes(note)) point.conflicts.push(note);
    }
    // 坐标分歧核对（不同链路理论上应是同一设备位置）
    if (pos && point.x !== null) {
      const d = distance({ x: point.x, y: point.y }, pos);
      if (d !== null && d > POSITION_EPS_M) {
        const note = `sequence ${seq} 副本坐标分歧 ${d.toFixed(1)}m`;
        if (!point.conflicts.includes(note)) point.conflicts.push(note);
      }
    }
    // 设备声明时间分歧
    if (Number.isFinite(observedAt) && point.observedAt &&
      Math.abs(observedAt - point.observedAt) > 5000) {
      const note = `sequence ${seq} 副本 observedAt 不一致`;
      if (!point.conflicts.includes(note)) point.conflicts.push(note);
    }
    // 用更早的设备观察时间与坐标补全（乱序到达时首条可能是后发记录）
    if (Number.isFinite(observedAt) && (!point.observedAt || observedAt < point.observedAt)) {
      point.observedAt = observedAt;
    }
    if (pos && (point.x === null || point.y === null)) {
      point.x = pos.x;
      point.y = pos.y;
    }
    return { point, created };
  }

  sortedPoints() {
    return [...this.points.values()].sort((a, b) => {
      if (a.sequence !== null && b.sequence !== null && a.sequence !== b.sequence) {
        return a.sequence - b.sequence;
      }
      return (a.observedAt ?? 0) - (b.observedAt ?? 0);
    });
  }

  /** 某网关（按转发网关 id 或 forwardedBy 名称）是否见过该规范点。 */
  pointObservedBy(point, gatewayId) {
    return point.copies.some(
      (c) => c.gatewayId === gatewayId || c.forwardedBy === gatewayId,
    );
  }

  /**
   * 覆盖缺口报告。
   * @param {object} opts gapTimeMs：相邻轨迹点设备时间差超过该值视为时间空洞
   */
  coverage(opts = {}) {
    const gapTimeMs = opts.gapTimeMs ?? 900_000;
    const points = this.sortedPoints();
    const numericSeqs = points.filter((p) => p.sequence !== null).map((p) => p.sequence);
    const seqMin = numericSeqs.length ? Math.min(...numericSeqs) : null;
    const seqMax = numericSeqs.length ? Math.max(...numericSeqs) : null;

    const seqSet = new Set(numericSeqs);
    const missingSequences = [];
    if (seqMin !== null && seqMax !== null) {
      for (let s = seqMin; s <= seqMax; s += 1) {
        if (!seqSet.has(s)) missingSequences.push(s);
      }
    }

    const gaps = [];
    for (let i = 1; i < points.length; i += 1) {
      const prev = points[i - 1];
      const cur = points[i];
      if (prev.sequence !== null && cur.sequence !== null && cur.sequence - prev.sequence > 1) {
        gaps.push({
          type: "missing-sequence",
          fromSequence: prev.sequence,
          toSequence: cur.sequence,
          missingCount: cur.sequence - prev.sequence - 1,
          fromAt: prev.observedAt,
          toAt: cur.observedAt,
          durationMs:
            prev.observedAt && cur.observedAt ? cur.observedAt - prev.observedAt : null,
        });
      }
      if (prev.observedAt && cur.observedAt) {
        const dt = cur.observedAt - prev.observedAt;
        if (dt > gapTimeMs) {
          gaps.push({
            type: "time-gap",
            fromSequence: prev.sequence,
            toSequence: cur.sequence,
            fromAt: prev.observedAt,
            toAt: cur.observedAt,
            durationMs: dt,
          });
        }
      }
    }

    const gwMap = new Map();
    const dualSequences = [];
    let pathLength = 0;
    for (let i = 0; i < points.length; i += 1) {
      const p = points[i];
      const gwIds = new Set(
        p.copies.map((c) => c.gatewayId).filter(Boolean),
      );
      if (gwIds.size >= 2) dualSequences.push(p.sequence);
      for (const gid of gwIds) {
        if (!gwMap.has(gid)) {
          gwMap.set(gid, { gatewayId: gid, pointSequences: [], firstAt: null, lastAt: null });
        }
        const stat = gwMap.get(gid);
        stat.pointSequences.push(p.sequence);
        if (p.observedAt) {
          stat.firstAt = stat.firstAt ? Math.min(stat.firstAt, p.observedAt) : p.observedAt;
          stat.lastAt = stat.lastAt ? Math.max(stat.lastAt, p.observedAt) : p.observedAt;
        }
      }
      if (i > 0) {
        pathLength += distance(points[i - 1], p) ?? 0;
      }
    }

    return {
      deviceId: this.deviceId,
      hardwareEpoch: this.hardwareEpoch,
      pointCount: points.length,
      copyCount: this.copyRecords,
      sequenceMin: seqMin,
      sequenceMax: seqMax,
      missingSequences,
      gaps,
      dualSequences,
      dualCount: dualSequences.length,
      gatewayCoverage: [...gwMap.values()].map((g) => ({
        ...g,
        pointCount: g.pointSequences.length,
        pointSequences: g.pointSequences,
      })),
      pathLengthM: Math.round(pathLength),
      conflicts: points.flatMap((p) => p.conflicts.map((note) => ({ sequence: p.sequence, note }))),
    };
  }
}

/**
 * 朴素基线：模拟“只认最后上线/当前负责网关”的做法——只保留最终负责网关转发的副本，
 * 再按序号归并。用于量化强制单网关归属会丢失多少真实轨迹。
 */
export function naiveLastGatewayCoverage(log, responsibleGatewayId) {
  const filtered = new TrackLog(log.deviceId, log.hardwareEpoch);
  for (const p of log.sortedPoints()) {
    const copies = p.copies.filter(
      (c) => c.gatewayId === responsibleGatewayId || c.forwardedBy === responsibleGatewayId,
    );
    if (copies.length === 0) continue;
    // 用首个副本构造一条最小记录喂给新日志
    const c = copies[0];
    filtered.ingest(
      {
        eventId: `${c.eventId}#naive`,
        messageId: p.messageId,
        sequence: p.sequence,
        observedAt: c.observedAt ? new Date(c.observedAt).toISOString() : null,
        receivedAt: c.receivedAt ? new Date(c.receivedAt).toISOString() : null,
        gatewayId: c.gatewayId,
        payload: { position: { x: p.x, y: p.y }, forwardedBy: c.forwardedBy },
      },
      {},
    );
  }
  const cov = filtered.coverage({ gapTimeMs: Number.MAX_SAFE_INTEGER });
  const canonical = log.coverage({ gapTimeMs: Number.MAX_SAFE_INTEGER });
  const keptSequences = new Set(cov.pointCount
    ? filtered.sortedPoints().map((p) => p.sequence)
    : []);
  const lostPoints = log.sortedPoints().filter((p) => !keptSequences.has(p.sequence));
  return {
    responsibleGatewayId,
    keptPointCount: cov.pointCount,
    canonicalPointCount: canonical.pointCount,
    lostCount: lostPoints.length,
    lostSequences: lostPoints.map((p) => p.sequence),
    naiveGapCount: cov.gaps.length,
  };
}

/**
 * 另一种错误基线：仅按坐标聚类 + 时间窗口去重。
 * 对同一坐标反复到达（真实往返）会被压成一个点。返回被错误折叠的访问次数证据。
 */
export function coordinateOnlyDedupe(points, { coordinateEpsM = 5, timeWindowMs = 30 * 60 * 1000 } = {}) {
  const sorted = [...points].sort((a, b) => (a.observedAt ?? 0) - (b.observedAt ?? 0));
  const clusters = [];
  for (const p of sorted) {
    if (p.x === null) continue;
    const hit = clusters.find(
      (c) => distance(c.representative, p) <= coordinateEpsM &&
        Math.abs((p.observedAt ?? 0) - c.lastAt) <= timeWindowMs,
    );
    if (hit) {
      hit.visits.push({ sequence: p.sequence, observedAt: p.observedAt });
      hit.lastAt = p.observedAt ?? hit.lastAt;
    } else {
      clusters.push({
        representative: { x: p.x, y: p.y },
        visits: [{ sequence: p.sequence, observedAt: p.observedAt }],
        lastAt: p.observedAt ?? 0,
      });
    }
  }
  return clusters
    .filter((c) => c.visits.length > 1)
    .map((c) => ({
      x: c.representative.x,
      y: c.representative.y,
      collapsedVisits: c.visits.length,
      sequences: c.visits.map((v) => v.sequence),
    }));
}
