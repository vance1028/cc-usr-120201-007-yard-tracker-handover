#!/usr/bin/env node
/**
 * 确定性合成场景生成器：用任意 seed 生成一套“另一套输入”的港区回放包，
 * 完整包含双网关可见、旧网关突然离线、安全配置更新与迟到归并组合。
 *
 * 用法：
 *   node src/generate-scenario.mjs --seed 42 --vehicles 3 --out fixtures/generated/port-generated.json
 *   node src/generate-scenario.mjs --seed 7 > /tmp/pack.json
 * 生成的包自带 expectations，可直接：node src/replay-cli.mjs <out>
 */
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

function mulberry32(seed) {
  let a = seed >>> 0;
  return function random() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const BASE_MS = Date.parse("2026-12-05T21:00:00.000Z");
const isoMin = (min, sec = 0) => new Date(BASE_MS + min * 60_000 + sec * 1000).toISOString();

function buildPack({ seed = 1, vehicleCount = 2 } = {}) {
  const rand = mulberry32(seed);
  const jitter = (n) => Math.round((rand() - 0.5) * n);
  const sid = `gen-${seed}`;
  const heroDevice = `dev-${sid}-hero`;
  const heroHo = `HO-${sid}-HERO`;

  const gateways = [
    { id: "gw-old", name: "生成·旧区网关", area: "OLD", position: { x: 250 + jitter(20), y: 850 + jitter(20) }, coverageRadius: 760 },
    { id: "gw-new", name: "生成·新区网关", area: "NEW", position: { x: 1600 + jitter(20), y: 400 + jitter(20) }, coverageRadius: 760 },
    { id: "gw-mid", name: "生成·通道网关", area: "MID", position: { x: 1000 + jitter(20), y: 600 + jitter(20) }, coverageRadius: 320 },
  ];

  const zones = [
    { id: "work-old", name: "生成旧作业面", kind: "work_area", polygon: [[0, 650], [650, 650], [650, 1200], [0, 1200]] },
    { id: "work-mid", name: "生成中央通道", kind: "work_area", polygon: [[600, 450], [1250, 450], [1250, 750], [600, 750]] },
    { id: "work-new", name: "生成新作业面", kind: "work_area", polygon: [[1150, 0], [2000, 0], [2000, 550], [1150, 550]] },
    { id: "rz-base", name: "生成基座禁行区", kind: "restricted", polygon: [[120, 760], [420, 760], [420, 1020], [120, 1020]] },
    { id: "rz-extra", name: "生成新增禁行区", kind: "restricted", polygon: [[1350, 300], [1600, 300], [1600, 520], [1350, 520]] },
  ];

  const devices = [{ id: heroDevice, kind: "vehicle_tracker", hardwareEpoch: `hw-${sid}`, registeredAt: "2026-11-25T08:00:00.000Z" }];
  const vehicles = [{
    vehicleId: `V-${sid}-H`, plate: `生成港·H${String(seed % 100).padStart(2, "0")}`, deviceId: heroDevice,
    fleetId: `fleet-${sid}`, kind: "straddle_carrier", initialGatewayId: "gw-old",
    shift: { shiftId: `shift-${sid}-hero`, startsAt: isoMin(0), endsAt: isoMin(180) },
    driver: { driverId: `drv-${sid}-h`, name: "生成驾驶员", validFrom: isoMin(0), validTo: isoMin(180) },
    allowedZones: ["work-old", "work-mid", "work-new"].map((zoneId) => ({ zoneId, validFrom: isoMin(0), validTo: isoMin(180) })),
  }];

  for (let i = 1; i < vehicleCount; i += 1) {
    const did = `dev-${sid}-${i}`;
    devices.push({ id: did, kind: "vehicle_tracker", hardwareEpoch: `hw-${sid}-${i}`, registeredAt: "2026-11-25T08:10:00.000Z" });
    vehicles.push({
      vehicleId: `V-${sid}-${i}`, plate: `生成港·${100 + i}`, deviceId: did, fleetId: `fleet-${sid}`,
      kind: "terminal_tractor", initialGatewayId: "gw-new",
      shift: { shiftId: `shift-${sid}-${i}`, startsAt: isoMin(0), endsAt: isoMin(180) },
      driver: { driverId: `drv-${sid}-${i}`, name: `生成司机${i}`, validFrom: isoMin(0), validTo: isoMin(180) },
      allowedZones: [{ zoneId: "work-mid", validFrom: isoMin(0), validTo: isoMin(180) }, { zoneId: "work-new", validFrom: isoMin(0), validTo: isoMin(180) }],
    });
  }

  const configReleases = [
    { configId: "cfg-gen", version: "v1", revision: 1, kind: "restricted_zones", issuedAt: isoMin(-20), targets: devices.map((d) => d.id), zones: ["rz-base"], note: "生成基线" },
    { configId: "cfg-gen", version: "v2", revision: 2, kind: "restricted_zones", issuedAt: isoMin(45), targets: devices.map((d) => d.id), zones: ["rz-base", "rz-extra"], note: "生成的班次中安全更新" },
  ];

  const stream = [];
  let e = 0;
  const add = (rec) => { stream.push({ eventId: `e-${sid}-${String(++e).padStart(3, "0")}`, ...rec }); };
  const track = (deviceId, seq, min, x, y, gw, extra = {}) => add({
    messageId: `m-${sid}-${deviceId.slice(-5)}-s${seq}`, deviceId, type: "track_packet", sequence: seq,
    observedAt: isoMin(min, extra.sec ?? 0), receivedAt: isoMin(min, (extra.sec ?? 0) + 4),
    gatewayId: gw, payload: { position: { x: x + jitter(0), y: y + jitter(0) }, speed: 10, ...extra.payload },
    ...extra.envelope,
  });
  const cfgAck = (deviceId, version, min, gw, result = "applied", extra = {}) => add({
    messageId: `m-${sid}-${deviceId.slice(-5)}-cfg-${version}`, deviceId, type: "config_ack", sequence: version === "v1" ? 1 : 2,
    observedAt: isoMin(min), receivedAt: isoMin(min, 5), gatewayId: gw,
    payload: { configId: "cfg-gen", version, revision: version === "v1" ? 1 : 2, result, appliedAt: result === "applied" ? isoMin(extra.appliedMin ?? min) : undefined, ...extra.payload },
  });
  const seen = (deviceId, min, gw, rssi) => add({
    messageId: `m-${sid}-seen-${e + 1}`, deviceId, type: "gateway_seen", sequence: 100 + e,
    observedAt: isoMin(min, 20), receivedAt: isoMin(min, 22), gatewayId: gw,
    payload: { gatewayId: gw, rssi, contact: "stable" },
  });

  const heroMsg = (seq) => `m-${sid}-${heroDevice.slice(-5)}-s${seq}`;

  // 配置基线回执
  cfgAck(heroDevice, "v1", -15, "gw-old");
  for (let i = 1; i < vehicleCount; i += 1) cfgAck(`dev-${sid}-${i}`, "v1", -14, "gw-new");

  // 背景车辆轨迹与 v2 快速应用
  for (let i = 1; i < vehicleCount; i += 1) {
    const did = `dev-${sid}-${i}`;
    [[1, 5, 1800, 150], [2, 20, 1850, 250], [3, 35, 1900, 350], [4, 50, 1850, 480], [5, 62, 1750, 480]]
      .forEach(([seq, min, x, y]) => track(did, seq, min, x, y, "gw-new"));
    cfgAck(did, "v2", 46, "gw-new");
  }

  // 主车轨迹（含真实往返、缺失序号、三重观测、乱序入口）
  track(heroDevice, 1, 5, 150, 1080, "gw-old");
  track(heroDevice, 2, 15, 300, 900, "gw-old", { payload: { note: "进入 rz-base，v1 实时告警" } });
  track(heroDevice, 3, 25, 450, 900, "gw-old");
  track(heroDevice, 4, 35, 620, 780, "gw-old");
  track(heroDevice, 5, 44, 760, 680, "gw-old");
  track(heroDevice, 5, 44, 760, 680, "gw-mid"); // 同 messageId 的第二链路副本
  track(heroDevice, 6, 48, 950, 600, "gw-old");
  track(heroDevice, 6, 48, 950, 600, "gw-mid");
  track(heroDevice, 6, 48, 950, 600, "gw-new");
  track(heroDevice, 7, 50, 1050, 620, "gw-mid");
  track(heroDevice, 7, 50, 1050, 620, "gw-new");
  // seq8 全链路丢失
  track(heroDevice, 9, 54, 1250, 560, "gw-mid");
  track(heroDevice, 9, 54, 1250, 560, "gw-new");
  track(heroDevice, 10, 56, 1050, 620, "gw-mid", { payload: { note: "坐标往返：第二次到达 W" } });
  track(heroDevice, 10, 56, 1050, 620, "gw-new");
  track(heroDevice, 11, 58, 1380, 480, "gw-new");
  track(heroDevice, 12, 60, 1480, 440, "gw-new");
  track(heroDevice, 13, 62, 1580, 400, "gw-new");
  track(heroDevice, 14, 64, 1700, 420, "gw-new");

  // 终端请求 + 调度接管 + 稳定探针
  add({
    messageId: `m-${sid}-req`, deviceId: heroDevice, type: "handover_requested", sequence: 200,
    observedAt: isoMin(38), receivedAt: isoMin(38, 6), gatewayId: "gw-new",
    payload: { reason: "generator-transition", strongestGateway: "gw-new" },
  });
  add({
    messageId: `m-${sid}-op`, deviceId: heroDevice, type: "operator_action", sequence: 201,
    observedAt: isoMin(40), receivedAt: isoMin(40),
    payload: { action: "request_takeover", handoverId: heroHo, deviceId: heroDevice, toGatewayId: "gw-new", by: "生成调度" },
  });
  seen(heroDevice, 40, "gw-new", -60);
  seen(heroDevice, 41.5, "gw-new", -57);
  seen(heroDevice, 42.6667, "gw-new", -55);

  // 旧网关离线（在排空截止前）
  add({
    messageId: `m-${sid}-off`, deviceId: heroDevice, type: "gateway_status", sequence: 202,
    observedAt: isoMin(50.4), receivedAt: isoMin(50.4, 5), gatewayId: "gw-old",
    payload: { gatewayId: "gw-old", status: "offline", reason: "生成的旧网关突发离线" },
  });

  // 迟到批次（在穿越轨迹 seq11-13 全部入库之后）：v2 applied 回执（设备 46 分已应用）、
  // seq5 缓存副本、排空回执 —— 服务端据此对历史穿越做迟到补判
  add({
    messageId: `m-${sid}-cv2late`, deviceId: heroDevice, type: "config_ack", sequence: 2,
    observedAt: isoMin(46), receivedAt: isoMin(63), gatewayId: "gw-old",
    payload: { configId: "cfg-gen", version: "v2", revision: 2, result: "applied", appliedAt: isoMin(46), commandId: "cmd-cfg-cfg-gen-v2", forwardedBy: "relay-gen" },
  });
  add({
    messageId: heroMsg(5), deviceId: heroDevice, type: "track_packet", sequence: 5,
    observedAt: isoMin(44), receivedAt: isoMin(63, 2), gatewayId: "gw-old",
    payload: { position: { x: 760, y: 680 }, speed: 10, forwardedBy: "relay-gen", cacheBatch: { batchId: `B-${sid}`, partial: true, seqRange: [5, 5] } },
  });
  add({
    messageId: `m-${sid}-drain`, deviceId: heroDevice, type: "command_receipt", sequence: 3,
    observedAt: isoMin(50.2), receivedAt: isoMin(63, 4), gatewayId: "gw-old",
    payload: { commandId: `cmd-drain-${heroHo}`, handoverId: heroHo, result: "drained", drainComplete: true, cacheStats: { tracks: 1, receipts: 2 }, forwardedBy: "relay-gen" },
  });

  // 调度确认两条告警
  add({
    messageId: `m-${sid}-ack1`, deviceId: heroDevice, type: "operator_action", sequence: 203,
    observedAt: isoMin(58), receivedAt: isoMin(58),
    payload: { action: "ack_alarm", alarmId: `ALM:${heroDevice}:v1:rz-base:s2`, by: "生成安全员" },
  });
  add({
    messageId: `m-${sid}-ack2`, deviceId: heroDevice, type: "operator_action", sequence: 204,
    observedAt: isoMin(64, 30), receivedAt: isoMin(64, 30),
    payload: { action: "ack_alarm", alarmId: `ALM:${heroDevice}:v2:rz-extra:s11`, by: "生成安全员" },
  });
  seen(heroDevice, 65, "gw-new", -52);

  const pack = {
    schema: "cc-yard-port-pack/v2",
    scenarioId: `port-generated-${sid}`,
    title: `生成场景 seed=${seed}（${vehicleCount} 车）`,
    description: "由 src/generate-scenario.mjs 确定性生成的可替换输入，组合验证双网关可见、旧网关离线与安全配置更新。",
    generatedBy: "src/generate-scenario.mjs",
    seed,
    simulation: {
      startTime: isoMin(-25), decisionAt: isoMin(66), settleAt: isoMin(70),
      probeMinReports: 2, probeSpanMs: 90000, probeFreshMs: 180000,
      drainMaxMs: 600000, offlineGraceMs: 30000, lateWindowMs: 600000,
      gapTimeMs: 1800000, contactFreshMs: 600000, dualWindowMs: 300000,
    },
    gateways, zones, devices, vehicles, configReleases,
    stream,
    expectations: [
      { id: "gen-no-errors", desc: "生成包无摄入错误", check: "run_errors", equals: 0 },
      { id: "gen-hero-eligible", desc: "主车清理后可接单", check: "eligible", deviceId: heroDevice, at: isoMin(66), value: true },
      { id: "gen-hero-responsible", desc: "负责网关切换到 gw-new", check: "responsible_gateway", deviceId: heroDevice, gatewayId: "gw-new", at: isoMin(60) },
      { id: "gen-handover-offline", desc: "旧网关离线兜底提交", check: "handover_status", deviceId: heroDevice, status: "committed", reason: "old-gateway-offline" },
      { id: "gen-effective-v2", desc: "迟到回执后实际生效 v2", check: "effective_config", deviceId: heroDevice, version: "v2", at: isoMin(60) },
      { id: "gen-points-13", desc: "规范点 13 个", check: "point_count", deviceId: heroDevice, count: 13 },
      { id: "gen-missing-8", desc: "seq8 缺失", check: "missing_sequences", deviceId: heroDevice, sequences: [8] },
      { id: "gen-dual", desc: "双网关观测序号集合", check: "dual_sequences", deviceId: heroDevice, sequences: [5, 6, 7, 9, 10], exact: true },
      { id: "gen-triple", desc: "seq6 三网关共见", check: "multi_gateway_sequences", deviceId: heroDevice, minGateways: 3, sequences: [6] },
      { id: "gen-revisit", desc: "坐标往返保留", check: "coordinate_revisit", deviceId: heroDevice, x: 1050, y: 620, minVisits: 2, sequences: [7, 10] },
      { id: "gen-alarms-2", desc: "两条告警", check: "alarm_count", deviceId: heroDevice, count: 2 },
      { id: "gen-base-alarm", desc: "基座告警 v1 实时已确认", check: "alarm", deviceId: heroDevice, zoneId: "rz-base", version: "v1", status: "acknowledged", detection: "live", acknowledged: true },
      { id: "gen-extra-alarm", desc: "新增区告警 v2 补判已确认", check: "alarm", deviceId: heroDevice, zoneId: "rz-extra", version: "v2", status: "acknowledged", detection: "late-reconciliation", acknowledged: true },
      { id: "gen-late-closed", desc: "迟到收集事项闭合", check: "item_status", itemId: `item:late-collection:${heroHo}`, status: "resolved" },
      { id: "gen-no-blocking", desc: "主车无阻断事项", check: "no_open_blocking_items", deviceId: heroDevice },
      { id: "gen-naive", desc: "朴素单网关基线丢失至少 4 点", check: "naive_lost_points", deviceId: heroDevice, minLost: 4 },
      ...vehicles.slice(1).map((v) => ({ id: `gen-${v.deviceId}-eligible`, desc: `${v.plate} 背景车可接单`, check: "eligible", deviceId: v.deviceId, at: isoMin(60), value: true })),
    ],
  };
  return pack;
}

function parseArgs(argv) {
  const opts = { seed: 1, vehicles: 2 };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--seed") opts.seed = Number(argv[++i]) || 1;
    else if (argv[i] === "--vehicles") opts.vehicles = Math.max(2, Math.min(6, Number(argv[++i]) || 2));
    else if (argv[i] === "--out") opts.out = argv[++i];
    else if (argv[i] === "--help" || argv[i] === "-h") opts.help = true;
  }
  return opts;
}

const isMain = process.argv[1] && import.meta.url === new URL(`file://${path.resolve(process.argv[1])}`).href;
if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log("用法：node src/generate-scenario.mjs --seed <n> --vehicles <2-6> [--out <file>]");
    process.exit(0);
  }
  const pack = buildPack({ seed: opts.seed, vehicleCount: opts.vehicles });
  const json = JSON.stringify(pack, null, 2);
  if (opts.out) {
    const outPath = path.resolve(opts.out);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, json + "\n");
    console.log(`已生成场景包：${outPath}（seed=${opts.seed}, vehicles=${opts.vehicles}, 记录 ${pack.stream.length} 条, 期望 ${pack.expectations.length} 条）`);
  } else {
    process.stdout.write(json + "\n");
  }
}

export { buildPack };
