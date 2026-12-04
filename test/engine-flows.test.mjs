import test from "node:test";
import assert from "node:assert/strict";
import { PortService } from "../src/core/PortService.mjs";

const DAY = "2026-12-03T";
/** 接受 "HH:MM" 或 "HH:MM:SS"，返回 UTC ISO 字符串。 */
function iso(input) {
  const [hh, mm, ss = "00"] = String(input).split(":");
  return `${DAY}${hh}:${mm}:${ss}.000Z`;
}
const at = (hm) => Date.parse(iso(hm));

function miniPack() {
  return {
    schema: "cc-yard-port-pack/v2",
    scenarioId: "mini-test",
    title: "最小流程测试包",
    simulation: {
      probeMinReports: 2, probeSpanMs: 90_000, probeFreshMs: 180_000,
      drainMaxMs: 480_000, offlineGraceMs: 30_000, lateWindowMs: 600_000,
      gapTimeMs: 1_800_000, contactFreshMs: 360_000, dualWindowMs: 300_000,
    },
    gateways: [
      { id: "GW-A", name: "旧网关", position: { x: 100, y: 100 }, coverageRadius: 500 },
      { id: "GW-B", name: "新网关", position: { x: 900, y: 900 }, coverageRadius: 500 },
    ],
    zones: [
      { id: "Z-WORK", name: "作业区", kind: "work_area", polygon: [[0, 0], [1000, 0], [1000, 1000], [0, 1000]] },
      { id: "R1", name: "禁行区一", kind: "restricted", polygon: [[0, 0], [300, 0], [300, 300], [0, 300]] },
      { id: "R2", name: "禁行区二", kind: "restricted", polygon: [[400, 400], [700, 400], [700, 700], [400, 700]] },
    ],
    devices: [{ id: "dev-1", kind: "vehicle_tracker", hardwareEpoch: "hw-1", registeredAt: "2026-11-01T00:00:00Z" }],
    vehicles: [{
      vehicleId: "V-1", plate: "测试·01", deviceId: "dev-1", initialGatewayId: "GW-A",
      shift: { shiftId: "shift-1", startsAt: iso("10:00"), endsAt: iso("12:00") },
      driver: { driverId: "drv-1", name: "测试司机", validFrom: iso("10:00"), validTo: iso("12:00") },
      allowedZones: [{ zoneId: "Z-WORK", validFrom: iso("10:00"), validTo: iso("12:00") }],
    }],
    configReleases: [
      { configId: "cfg", version: "v1", revision: 1, kind: "restricted_zones", issuedAt: iso("09:50"), targets: ["dev-1"], zones: ["R1"] },
    ],
    stream: [],
    expectations: [],
  };
}

function record(type, { eventId, received, observed, gatewayId, payload = {}, deviceId = "dev-1", sequence = 1 } = {}) {
  return {
    eventId: eventId ?? `e-${Math.random()}`,
    messageId: `m-${eventId ?? "x"}`,
    deviceId, type, sequence,
    observedAt: observed ?? received,
    receivedAt: received,
    gatewayId,
    payload,
  };
}

function actionRecord(action, received, payload = {}) {
  return record("operator_action", {
    eventId: `op-${action}-${received}`, received, observed: received,
    payload: { action, by: "测试调度", ...payload },
  });
}

function seededService() {
  const svc = new PortService();
  svc.loadPack(miniPack());
  // v1 配置在 09:55 已生效（发布在首条记录 tick 时触发，随后回执闭合）
  svc.ingest(record("config_ack", {
    eventId: "ack-v1", received: iso("09:55"), observed: iso("09:55"), gatewayId: "GW-A",
    payload: { configId: "cfg", version: "v1", result: "applied", appliedAt: iso("09:55") },
  }));
  // 旧网关 10:04 仍在稳定联系
  svc.ingest(record("gateway_seen", {
    eventId: "seen-a-1004", received: iso("10:04:02"), observed: iso("10:04:00"), gatewayId: "GW-A",
    payload: { gatewayId: "GW-A", rssi: -60 },
  }));
  return svc;
}

test("撤回进行中的接管：负责网关保持旧网关，阻断事项解除后可接单", () => {
  const svc = seededService();
  svc.ingest(actionRecord("request_takeover", iso("10:05:00"), { handoverId: "HO-T1", toGatewayId: "GW-B", reason: "测试" }));
  let h = svc.handovers.get("HO-T1");
  assert.equal(h.status, "active");
  assert.equal(svc.responsibleFor("dev-1", at("10:05")), "GW-A");
  assert.ok(svc.items.get("item:handover-active:HO-T1")?.status === "open");

  svc.ingest(actionRecord("withdraw", iso("10:06:00"), { handoverId: "HO-T1", reason: "信号仍稳定在旧区" }));
  h = svc.handovers.get("HO-T1");
  assert.equal(h.status, "withdrawn");
  assert.equal(svc.responsibleFor("dev-1", at("10:07")), "GW-A");
  assert.equal(svc.items.get("item:handover-active:HO-T1").status, "dismissed");

  const verdict = svc.evaluateVehicle("V-1", at("10:07"));
  assert.equal(verdict.eligible, true, JSON.stringify(verdict.reasons));
});

test("无稳定探针证据时人工确认：提交并标记豁免，迟到窗口到期后自动闭合", () => {
  const svc = seededService();
  svc.ingest(record("gateway_seen", {
    eventId: "seen-b-100520", received: iso("10:05:22"), observed: iso("10:05:20"), gatewayId: "GW-B",
    payload: { gatewayId: "GW-B", rssi: -80 },
  }));
  svc.ingest(actionRecord("request_takeover", iso("10:05:00"), { handoverId: "HO-T2", toGatewayId: "GW-B" }));
  svc.ingest(actionRecord("manual_confirm", iso("10:05:30"), { handoverId: "HO-T2", note: "调度现场确认" }));
  const h = svc.handovers.get("HO-T2");
  assert.equal(h.status, "committed");
  assert.equal(h.commit.reason, "operator-manual");
  assert.equal(h.commit.probeProven, false);
  assert.equal(svc.responsibleFor("dev-1", at("10:06")), "GW-B");
  assert.equal(svc.items.get("item:late-collection:HO-T2").status, "open");

  // 新网关 10:15:50 仍有联系；推进到迟到窗口之后
  svc.ingest(record("gateway_seen", {
    eventId: "seen-b-101550", received: iso("10:15:52"), observed: iso("10:15:50"), gatewayId: "GW-B",
    payload: { gatewayId: "GW-B", rssi: -58 },
  }));
  svc.tick(at("10:16:00"));
  assert.equal(svc.items.get("item:late-collection:HO-T2").status, "resolved");
  const verdict = svc.evaluateVehicle("V-1", at("10:16"));
  assert.equal(verdict.eligible, true, JSON.stringify(verdict.reasons));
});

test("旧网关突然离线且无排空回执：宽限后自动提交新网关，迟到回执可再闭合事项", () => {
  const svc = seededService();
  svc.ingest(actionRecord("request_takeover", iso("10:05:00"), { handoverId: "HO-T3", toGatewayId: "GW-B" }));
  // 新区稳定探针（跨 90s）
  for (const [id, hm] of [["b1", "10:05:20"], ["b2", "10:06:30"], ["b3", "10:07:40"]]) {
    svc.ingest(record("gateway_seen", {
      eventId: `seen-b-${id}`, received: iso(hm), observed: iso(hm), gatewayId: "GW-B",
      payload: { gatewayId: "GW-B", rssi: -55 },
    }));
  }
  const h0 = svc.handovers.get("HO-T3");
  assert.equal(h0.phase, "drain");
  assert.ok(h0.drain.commandId.startsWith("cmd-drain-HO-T3"));

  // 旧网关离线（排空窗口内）
  svc.ingest(record("gateway_status", {
    eventId: "gw-off-a", received: iso("10:08:05"), observed: iso("10:08:00"), gatewayId: "GW-A",
    payload: { gatewayId: "GW-A", status: "offline", reason: "断电" },
  }));
  // 一条新区轨迹到来驱动时钟越过离线宽限
  svc.ingest(record("track_packet", {
    eventId: "t-b-1009", received: iso("10:09:04"), observed: iso("10:09:00"), gatewayId: "GW-B", sequence: 1,
    payload: { position: { x: 800, y: 800 } },
  }));
  const h = svc.handovers.get("HO-T3");
  assert.equal(h.status, "committed");
  assert.equal(h.commit.reason, "old-gateway-offline");
  assert.equal(svc.responsibleFor("dev-1", at("10:10")), "GW-B");
  assert.equal(svc.gateways.get("GW-A").status, "offline");
  assert.equal(svc.items.get("item:handover-active:HO-T3").status, "resolved");
  assert.equal(svc.items.get("item:late-collection:HO-T3").status, "open");

  // 旧网关迟到的排空回执（经中继）到达
  svc.ingest(record("command_receipt", {
    eventId: "rd-late", received: iso("10:12:00"), observed: iso("10:08:20"), gatewayId: "GW-A",
    payload: { commandId: "cmd-drain-HO-T3", handoverId: "HO-T3", result: "drained", drainComplete: true },
  }));
  assert.equal(svc.items.get("item:late-collection:HO-T3").status, "resolved");
  assert.equal(svc.handovers.get("HO-T3").drain.completeEventId, "rd-late");
});

test("配置版本裁决：计划版本不冒充生效；迟到 applied 回执触发历史告警补判与事项闭合", () => {
  const svc = seededService();
  // 10:00 进入已生效 v1 的 R1 → 实时告警
  svc.ingest(record("track_packet", {
    eventId: "t-r1", received: iso("10:00:04"), observed: iso("10:00:00"), gatewayId: "GW-A", sequence: 1,
    payload: { position: { x: 150, y: 150 } },
  }));
  let alarms = [...svc.alarms.values()];
  assert.equal(alarms.length, 1);
  assert.equal(alarms[0].basisVersion, "v1");
  assert.equal(alarms[0].detection, "live");
  assert.equal(svc.items.get("item:boundary-alarm:ALM:dev-1:v1:R1:s1").status, "open");
  let verdict = svc.evaluateVehicle("V-1", at("10:01"));
  assert.equal(verdict.eligible, false);
  assert.ok(verdict.reasons.some((r) => r.code === "boundary-alarm-unack"));

  // 安全部门 10:05 发布 v2（含 R2），终端尚未 applied
  svc.publishConfigRelease({ configId: "cfg", version: "v2", revision: 2, issuedAt: iso("10:05"), zones: ["R1", "R2"], targets: ["dev-1"] });
  assert.equal(svc.items.get("item:config-pending:dev-1:cfg@v2").status, "open");

  // 10:06 车辆进入 R2；实时裁决仍用 v1，不应产生 R2 告警
  svc.ingest(record("track_packet", {
    eventId: "t-r2", received: iso("10:06:04"), observed: iso("10:06:00"), gatewayId: "GW-B", sequence: 2,
    payload: { position: { x: 550, y: 550 } },
  }));
  assert.equal([...svc.alarms.values()].filter((a) => a.zoneId === "R2").length, 0);
  verdict = svc.evaluateVehicle("V-1", at("10:07"));
  assert.ok(verdict.reasons.some((r) => r.code === "config-pending"));

  // 迟到的 v2 applied 回执：设备 10:05:30 已应用，服务端 10:20 才收到
  svc.ingest(record("config_ack", {
    eventId: "ack-v2-late", received: iso("10:20:00"), observed: iso("10:05:30"), gatewayId: "GW-A",
    payload: { configId: "cfg", version: "v2", revision: 2, result: "applied", appliedAt: iso("10:05:30") },
  }));
  const r2Alarm = [...svc.alarms.values()].find((a) => a.zoneId === "R2");
  assert.ok(r2Alarm, "迟到回执后应对历史穿越补判 R2 告警");
  assert.equal(r2Alarm.basisVersion, "v2");
  assert.equal(r2Alarm.detection, "late-reconciliation");
  assert.equal(svc.items.get("item:config-pending:dev-1:cfg@v2").status, "resolved");

  // 调度确认两条告警 + 新网关最新联系
  svc.ingest(actionRecord("ack_alarm", iso("10:21:00"), { alarmId: "ALM:dev-1:v1:R1:s1" }));
  svc.ingest(actionRecord("ack_alarm", iso("10:21:01"), { alarmId: r2Alarm.id }));
  svc.ingest(record("gateway_seen", {
    eventId: "seen-a-1021", received: iso("10:21:10"), observed: iso("10:21:08"), gatewayId: "GW-A",
    payload: { gatewayId: "GW-A" },
  }));
  verdict = svc.evaluateVehicle("V-1", at("10:21:10"));
  assert.equal(verdict.eligible, true, JSON.stringify(verdict.reasons));
});

test("驾驶人授权与允许区域有效期独立失效会阻断接单", () => {
  const svc = new PortService();
  const pack = miniPack();
  pack.vehicles[0].driver.validTo = iso("10:30");
  pack.vehicles[0].allowedZones[0].validTo = iso("10:45");
  svc.loadPack(pack);
  svc.ingest(record("gateway_seen", { eventId: "seen-a", received: iso("10:05:02"), observed: iso("10:05:00"), gatewayId: "GW-A", payload: { gatewayId: "GW-A" } }));
  // 配置 v1 未回执 → 会有 config-pending；先补 applied
  svc.ingest(record("config_ack", { eventId: "ack-v1", received: iso("09:55:05"), observed: iso("09:55:00"), gatewayId: "GW-A", payload: { configId: "cfg", version: "v1", result: "applied" } }));
  const v1031 = svc.evaluateVehicle("V-1", at("10:31"));
  assert.ok(v1031.reasons.some((r) => r.code === "driver-validity-expired"));
  const v1046 = svc.evaluateVehicle("V-1", at("10:46"));
  assert.ok(v1046.reasons.some((r) => r.code === "allowed-zone-expired"));
  assert.equal(v1046.eligible, false);
});
