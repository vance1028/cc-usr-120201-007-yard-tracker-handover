import fs from "node:fs";
import path from "node:path";
import { parseTime, normalizePosition } from "./util.mjs";

/**
 * 港区回放场景包 v2 加载与结构校验。
 *
 * 与 docs/message-contract.md 描述的资料包（scenario.json，契约 v1 风格）兼容其
 * 事件信封字段；v2 包额外声明 gateways / zones / vehicles（含班次、驾驶人、
 * 允许区域的独立有效期）/ configReleases，并带可执行 expectations。
 */

export const PACK_SCHEMA = "cc-yard-port-pack/v2";

export function readPack(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

export function isPortPack(value) {
  return (
    value &&
    typeof value === "object" &&
    (value.schema === PACK_SCHEMA ||
      (Array.isArray(value.gateways) &&
        Array.isArray(value.vehicles) &&
        Array.isArray(value.stream)))
  );
}

function requireTime(errors, where, value) {
  if (!parseTime(value)) errors.push(`${where} 时间无效：${value ?? "缺失"}`);
}

/** 校验场景包；返回错误数组（空数组表示通过）。 */
export function validatePack(pack) {
  const errors = [];
  if (!pack || typeof pack !== "object") return ["场景包必须是 JSON 对象"];
  for (const key of ["scenarioId", "title", "gateways", "zones", "vehicles", "stream"]) {
    if (!(key in pack)) errors.push(`缺少顶层字段：${key}`);
  }
  if (errors.length) return errors;

  const gwIds = new Set();
  for (const gw of pack.gateways) {
    if (!gw.id || !gw.name) errors.push("gateways 项必须包含 id 和 name");
    if (gwIds.has(gw.id)) errors.push(`网关 id 重复：${gw.id}`);
    gwIds.add(gw.id);
    if (!normalizePosition(gw.position)) errors.push(`网关 ${gw.id} 缺少有效 position{x,y}`);
  }

  const zoneIds = new Set();
  for (const zone of pack.zones) {
    if (!zone.id || !zone.name || !zone.kind) errors.push("zones 项必须包含 id、name、kind");
    if (zoneIds.has(zone.id)) errors.push(`区域 id 重复：${zone.id}`);
    zoneIds.add(zone.id);
    const ring = Array.isArray(zone.polygon) ? zone.polygon : [];
    if (ring.length < 3 || ring.some((p) => !normalizePosition(p))) {
      errors.push(`区域 ${zone.id} 的 polygon 至少需要 3 个有效坐标`);
    }
  }

  const deviceIds = new Set((pack.devices ?? []).map((d) => d?.id));
  for (const device of pack.devices ?? []) {
    if (!device.id || !device.kind || !device.hardwareEpoch) {
      errors.push(`devices 项必须包含 id、kind、hardwareEpoch：${JSON.stringify(device)}`);
    }
    requireTime(errors, `设备 ${device.id} registeredAt`, device.registeredAt);
  }

  const vehicleIds = new Set();
  for (const v of pack.vehicles) {
    if (!v.vehicleId || !v.plate || !v.deviceId) {
      errors.push("vehicles 项必须包含 vehicleId、plate、deviceId");
      continue;
    }
    if (vehicleIds.has(v.vehicleId)) errors.push(`车辆 id 重复：${v.vehicleId}`);
    vehicleIds.add(v.vehicleId);
    if (!deviceIds.has(v.deviceId)) {
      // 允许 vehicles 内联登记设备身份
      deviceIds.add(v.deviceId);
    }
    if (!gwIds.has(v.initialGatewayId)) {
      errors.push(`车辆 ${v.vehicleId} 的 initialGatewayId 未知：${v.initialGatewayId}`);
    }
    const shift = v.shift ?? {};
    if (!shift.shiftId) errors.push(`车辆 ${v.vehicleId} 缺少 shift.shiftId`);
    requireTime(errors, `车辆 ${v.vehicleId} 班次开始`, shift.startsAt);
    requireTime(errors, `车辆 ${v.vehicleId} 班次结束`, shift.endsAt);
    if (parseTime(shift.startsAt) && parseTime(shift.endsAt) &&
      parseTime(shift.startsAt) >= parseTime(shift.endsAt)) {
      errors.push(`车辆 ${v.vehicleId} 班次时间窗口无效`);
    }
    if (!v.driver?.driverId || !v.driver?.name) {
      errors.push(`车辆 ${v.vehicleId} 缺少 driver{driverId,name}`);
    } else {
      requireTime(errors, `驾驶人 ${v.driver.driverId} 有效期开始`, v.driver.validFrom);
      requireTime(errors, `驾驶人 ${v.driver.driverId} 有效期结束`, v.driver.validTo);
    }
    if (!Array.isArray(v.allowedZones) || v.allowedZones.length === 0) {
      errors.push(`车辆 ${v.vehicleId} 必须声明 allowedZones（允许区域有独立有效期）`);
    }
    for (const grant of v.allowedZones ?? []) {
      if (!zoneIds.has(grant.zoneId)) errors.push(`车辆 ${v.vehicleId} 引用未知区域：${grant.zoneId}`);
      requireTime(errors, `允许区域 ${grant.zoneId} 生效开始`, grant.validFrom);
      requireTime(errors, `允许区域 ${grant.zoneId} 生效结束`, grant.validTo);
    }
  }

  const releaseKeys = new Set();
  for (const rel of pack.configReleases ?? []) {
    if (!rel.configId || !rel.version || !rel.kind) {
      errors.push("configReleases 项必须包含 configId、version、kind");
      continue;
    }
    const key = `${rel.configId}@${rel.version}`;
    if (releaseKeys.has(key)) errors.push(`配置版本重复：${key}`);
    releaseKeys.add(key);
    requireTime(errors, `配置 ${key} issuedAt`, rel.issuedAt);
    if (rel.kind === "restricted_zones") {
      for (const zid of rel.zones ?? []) {
        if (!zoneIds.has(zid)) errors.push(`配置 ${key} 引用未知禁行区：${zid}`);
      }
    }
    for (const target of rel.targets ?? []) {
      if (!deviceIds.has(target)) errors.push(`配置 ${key} 目标设备未知：${target}`);
    }
  }

  const eventIds = new Set();
  for (const ev of pack.stream ?? []) {
    if (!ev.eventId || !ev.deviceId || !ev.type || !ev.observedAt) {
      errors.push(`流记录字段不完整：${JSON.stringify(ev).slice(0, 160)}`);
      continue;
    }
    if (eventIds.has(ev.eventId)) errors.push(`eventId 重复：${ev.eventId}`);
    eventIds.add(ev.eventId);
    if (!deviceIds.has(ev.deviceId)) errors.push(`事件 ${ev.eventId} 引用未知设备：${ev.deviceId}`);
    requireTime(errors, `事件 ${ev.eventId} observedAt`, ev.observedAt);
    requireTime(errors, `事件 ${ev.eventId} receivedAt`, ev.receivedAt);
    if (typeof ev.payload !== "object" || ev.payload === null || Array.isArray(ev.payload)) {
      errors.push(`事件 ${ev.eventId} payload 必须是对象`);
    }
    if (ev.type === "track_packet") {
      if (ev.sequence === undefined || ev.sequence === null) {
        errors.push(`轨迹包 ${ev.eventId} 缺少设备内递增 sequence`);
      }
      const pos = normalizePosition(ev.payload?.position ?? ev.payload);
      if (!pos) errors.push(`轨迹包 ${ev.eventId} 缺少有效坐标（payload.position 或 x/y）`);
    }
  }

  for (const exp of pack.expectations ?? []) {
    if (!exp.id || !exp.check) errors.push("expectations 项必须包含 id 和 check");
  }
  return errors;
}

/** 列出目录下可作为回放包的 JSON 文件。 */
export function listPackFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => {
      const full = path.join(dir, f);
      let title = f;
      let scenarioId = f;
      let schema = null;
      try {
        const parsed = JSON.parse(fs.readFileSync(full, "utf8"));
        title = parsed.title ?? parsed.description ?? f;
        scenarioId = parsed.scenarioId ?? f;
        schema = parsed.schema ?? (isPortPack(parsed) ? PACK_SCHEMA : "contract-v1");
      } catch {
        title = `${f}（JSON 解析失败）`;
      }
      return { file: f, path: full, title, scenarioId, schema };
    })
    .sort((a, b) => a.file.localeCompare(b.file));
}

/**
 * 解析用户给出的场景路径：
 * 绝对路径 / 相对 cwd / 相对仓库 fixtures 目录 / 仅文件名。
 */
export function resolvePackPath(input, { cwd = process.cwd(), fixturesDir } = {}) {
  if (!input) return null;
  if (path.isAbsolute(input) && fs.existsSync(input)) return input;
  const byCwd = path.resolve(cwd, input);
  if (fs.existsSync(byCwd)) return byCwd;
  if (fixturesDir) {
    const byFixtures = path.join(fixturesDir, input);
    if (fs.existsSync(byFixtures)) return byFixtures;
    const byFixturesNested = path.join(fixturesDir, "generated", input);
    if (fs.existsSync(byFixturesNested)) return byFixturesNested;
  }
  return byCwd; // 不存在时返回解析路径，由调用方报错
}
