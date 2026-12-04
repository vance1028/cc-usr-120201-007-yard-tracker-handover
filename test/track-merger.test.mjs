import test from "node:test";
import assert from "node:assert/strict";
import { TrackLog, naiveLastGatewayCoverage, coordinateOnlyDedupe } from "../src/core/track-merger.mjs";

function rec(overrides = {}) {
  return {
    eventId: "e1",
    messageId: "m1",
    deviceId: "dev-1",
    type: "track_packet",
    sequence: 1,
    observedAt: "2026-12-03T10:00:00.000Z",
    receivedAt: "2026-12-03T10:00:04.000Z",
    gatewayId: "GW-A",
    payload: { position: { x: 100, y: 200 } },
    ...overrides,
  };
}

test("同一 messageId 经多网关重复转发合并为一个规范点并保留全部副本", () => {
  const log = new TrackLog("dev-1", "hw-1");
  log.ingest(rec({ eventId: "e-a", messageId: "m-7", sequence: 7, gatewayId: "GW-A", receivedAt: "2026-12-03T10:00:04Z" }));
  log.ingest(rec({ eventId: "e-b", messageId: "m-7", sequence: 7, gatewayId: "GW-B", receivedAt: "2026-12-03T10:00:09Z" }));
  log.ingest(rec({ eventId: "e-c", messageId: "m-7", sequence: 7, gatewayId: "GW-B", payload: { position: { x: 100, y: 200 }, forwardedBy: "retry" } }));
  assert.equal(log.points.size, 1);
  const p = log.points.get(7);
  assert.equal(p.copies.length, 3);
  assert.deepEqual(p.copies.map((c) => c.eventId), ["e-a", "e-b", "e-c"]);
  assert.deepEqual([...new Set(p.copies.map((c) => c.gatewayId))].sort(), ["GW-A", "GW-B"]);
  assert.equal(log.coverage().dualSequences[0], 7);
});

test("eventId 重复的入口重放不产生重复副本", () => {
  const log = new TrackLog("dev-1", "hw-1");
  const r = rec();
  log.ingest(r);
  log.ingest({ ...r }); // 同一 eventId
  assert.equal(log.points.get(1).copies.length, 1);
});

test("乱序到达按序号排序，缺口序号被识别", () => {
  const log = new TrackLog("dev-1", "hw-1");
  log.ingest(rec({ eventId: "e9", sequence: 9, observedAt: "2026-12-03T10:09:00Z", payload: { position: { x: 900, y: 500 } } }));
  log.ingest(rec({ eventId: "e7", sequence: 7, observedAt: "2026-12-03T10:07:00Z", payload: { position: { x: 700, y: 500 } } }));
  log.ingest(rec({ eventId: "e8", sequence: 8, observedAt: "2026-12-03T10:08:00Z", payload: { position: { x: 800, y: 500 } } }));
  const sorted = log.sortedPoints().map((p) => p.sequence);
  assert.deepEqual(sorted, [7, 8, 9]);
  const cov = log.coverage();
  assert.deepEqual(cov.missingSequences, []);
  // 再插入 seq5（缺 6）
  log.ingest(rec({ eventId: "e5", sequence: 5, observedAt: "2026-12-03T10:05:00Z", payload: { position: { x: 500, y: 500 } } }));
  const cov2 = log.coverage();
  assert.deepEqual(cov2.missingSequences, [6]);
  assert.ok(cov2.gaps.some((g) => g.type === "missing-sequence" && g.fromSequence === 5 && g.toSequence === 7));
});

test("同一坐标的三次真实往返按不同序号保留，不被坐标去重折叠", () => {
  const log = new TrackLog("dev-1", "hw-1");
  const visits = [
    [7, "10:05:00"], [10, "10:25:00"], [12, "10:45:00"],
  ];
  for (const [seq, hm] of visits) {
    log.ingest(rec({
      eventId: `e-${seq}`, sequence: seq,
      observedAt: `2026-12-03T${hm}.000Z`,
      receivedAt: `2026-12-03T${hm.slice(0, 5)}:04.000Z`,
      payload: { position: { x: 760, y: 520 } },
    }));
  }
  assert.equal(log.points.size, 3);
  const clusters = coordinateOnlyDedupe(log.sortedPoints());
  const hit = clusters.find((c) => c.x === 760 && c.y === 520);
  assert.ok(hit, "坐标-only 去重会把三次访问聚成一个簇（用于对照）");
  assert.equal(hit.collapsedVisits, 3);
  assert.deepEqual(hit.sequences, [7, 10, 12]);
});

test("时间空洞按 observedAt 间隔识别", () => {
  const log = new TrackLog("dev-1", "hw-1");
  log.ingest(rec({ eventId: "e1", sequence: 1, observedAt: "2026-12-03T10:00:00Z", payload: { position: { x: 1, y: 1 } } }));
  log.ingest(rec({ eventId: "e2", sequence: 2, observedAt: "2026-12-03T11:30:00Z", payload: { position: { x: 2, y: 2 } } }));
  const cov = log.coverage({ gapTimeMs: 15 * 60 * 1000 });
  assert.ok(cov.gaps.some((g) => g.type === "time-gap" && g.durationMs === 5400_000));
});

test("朴素“只认最终负责网关”基线会丢失仅旧网关观测的点", () => {
  const log = new TrackLog("dev-1", "hw-1");
  log.ingest(rec({ eventId: "a1", sequence: 1, gatewayId: "GW-A", payload: { position: { x: 1, y: 1 } } }));
  log.ingest(rec({ eventId: "a2", sequence: 2, gatewayId: "GW-A", payload: { position: { x: 2, y: 2 } } }));
  log.ingest(rec({ eventId: "b3", sequence: 3, gatewayId: "GW-B", payload: { position: { x: 3, y: 3 } } }));
  log.ingest(rec({ eventId: "ab4a", sequence: 4, gatewayId: "GW-A", payload: { position: { x: 4, y: 4 } } }));
  log.ingest(rec({ eventId: "ab4b", sequence: 4, gatewayId: "GW-B", payload: { position: { x: 4, y: 4 } } }));
  const naive = naiveLastGatewayCoverage(log, "GW-B");
  assert.equal(naive.canonicalPointCount, 4);
  assert.equal(naive.keptPointCount, 2); // seq3, seq4
  assert.deepEqual(naive.lostSequences, [1, 2]);
  assert.equal(naive.lostCount, 2);
});

test("同序号副本坐标分歧被记录为冲突但不丢点", () => {
  const log = new TrackLog("dev-1", "hw-1");
  log.ingest(rec({ eventId: "e1", sequence: 5, payload: { position: { x: 100, y: 100 } } }));
  const { point } = log.ingest(rec({ eventId: "e2", sequence: 5, payload: { position: { x: 130, y: 100 } } }));
  assert.equal(log.points.size, 1);
  assert.ok(point.conflicts.length >= 1);
  const cov = log.coverage();
  assert.equal(cov.conflicts.length, 1);
});
