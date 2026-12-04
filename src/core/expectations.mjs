import { parseTime } from "./util.mjs";

/**
 * 场景 expectations 的机器可执行断言。
 * 每个期望：{ id, desc, check, ...params }，返回 { id, desc, check, pass, expected, actual }。
 * 这让 fixtures 自带“验收标准”，CLI / HTTP / 测试共用同一判定。
 */

function findVehicle(service, deviceId) {
  const v = service.vehicleForDevice(deviceId);
  if (!v) throw new Error(`期望引用未知设备 ${deviceId}`);
  return v;
}

function latestHandover(service, deviceId) {
  return service.latestHandoverForDevice(deviceId);
}

export function evaluateExpectation(service, exp) {
  const base = { id: exp.id, desc: exp.desc ?? exp.check, check: exp.check, pass: false, expected: null, actual: null };
  try {
    switch (exp.check) {
      case "run_errors": {
        const errors = service.ingestErrors ?? [];
        base.expected = exp.equals ?? 0;
        base.actual = errors.length;
        base.pass = errors.length === (exp.equals ?? 0);
        if (!base.pass) base.detail = errors.slice(0, 5);
        return base;
      }

      case "eligible": {
        const at = exp.at ? parseTime(exp.at) : service.now();
        const verdict = service.evaluateVehicle(findVehicle(service, exp.deviceId).vehicleId, at);
        base.expected = exp.value ?? true;
        base.actual = verdict.eligible;
        base.pass = verdict.eligible === (exp.value ?? true);
        base.reasons = verdict.reasons;
        return base;
      }

      case "decision": {
        const at = exp.at ? parseTime(exp.at) : service.now();
        const verdict = service.evaluateVehicle(findVehicle(service, exp.deviceId).vehicleId, at);
        base.expected = exp.value;
        base.actual = verdict.decision;
        base.pass = verdict.decision === exp.value;
        base.reasons = verdict.reasons;
        return base;
      }

      case "reason_codes_include": {
        const at = exp.at ? parseTime(exp.at) : service.now();
        const verdict = service.evaluateVehicle(findVehicle(service, exp.deviceId).vehicleId, at);
        const codes = verdict.reasons.map((r) => r.code);
        base.expected = exp.codes;
        base.actual = codes;
        base.pass = exp.codes.every((c) => codes.includes(c));
        return base;
      }

      case "responsible_gateway": {
        const at = exp.at ? parseTime(exp.at) : service.now();
        const actual = service.responsibleFor(exp.deviceId, at);
        base.expected = exp.gatewayId;
        base.actual = actual;
        base.pass = actual === exp.gatewayId;
        return base;
      }

      case "gateway_status": {
        const gw = service.gateways.get(exp.gatewayId);
        base.expected = exp.status;
        base.actual = gw?.status ?? null;
        base.pass = gw?.status === exp.status;
        return base;
      }

      case "handover_status": {
        const h = exp.handoverId ? service.handovers.get(exp.handoverId) : latestHandover(service, exp.deviceId);
        base.expected = { status: exp.status ?? null, phase: exp.phase ?? null, reason: exp.reason ?? null };
        base.actual = h ? { status: h.status, phase: h.phase, reason: h.commit?.reason ?? null } : null;
        base.pass =
          !!h &&
          (exp.status === undefined || h.status === exp.status) &&
          (exp.phase === undefined || h.phase === exp.phase) &&
          (exp.reason === undefined || h.commit?.reason === exp.reason);
        return base;
      }

      case "effective_config": {
        const at = exp.at ? parseTime(exp.at) : service.now();
        const eff = service.effectiveConfigAt(exp.deviceId, at);
        base.expected = exp.version;
        base.actual = eff?.version ?? null;
        base.pass = eff?.version === exp.version;
        return base;
      }

      case "planned_config": {
        const planned = service.latestPlannedForDevice(exp.deviceId);
        base.expected = exp.version;
        base.actual = planned?.version ?? null;
        base.pass = planned?.version === exp.version;
        return base;
      }

      case "point_count": {
        const cov = service.deviceCoverage(exp.deviceId);
        const actual = Array.isArray(cov) ? cov.reduce((n, c) => n + c.pointCount, 0) : cov?.pointCount ?? 0;
        base.expected = exp.count;
        base.actual = actual;
        base.pass = actual === exp.count;
        return base;
      }

      case "sequence_present": {
        const logs = service.tracksByDevice.get(exp.deviceId);
        let found = false;
        for (const log of logs?.values() ?? []) if (log.points.has(exp.sequence)) found = true;
        base.expected = true;
        base.actual = found;
        base.pass = found === (exp.value ?? true);
        return base;
      }

      case "missing_sequences": {
        const cov = service.deviceCoverage(exp.deviceId);
        const missing = Array.isArray(cov) ? cov.flatMap((c) => c.missingSequences) : cov?.missingSequences ?? [];
        base.expected = exp.sequences;
        base.actual = missing.sort((a, b) => a - b);
        base.pass = exp.sequences.every((s) => missing.includes(s));
        return base;
      }

      case "dual_sequences": {
        const cov = service.deviceCoverage(exp.deviceId);
        const dual = Array.isArray(cov) ? cov.flatMap((c) => c.dualSequences) : cov?.dualSequences ?? [];
        const actual = [...dual].sort((a, b) => a - b);
        base.expected = exp.sequences;
        base.actual = actual;
        base.pass = exp.exact
          ? JSON.stringify(actual) === JSON.stringify([...exp.sequences].sort((a, b) => a - b))
          : exp.sequences.every((s) => actual.includes(s));
        return base;
      }

      case "multi_gateway_sequences": {
        const minGateways = exp.minGateways ?? 3;
        const logs = service.tracksByDevice.get(exp.deviceId);
        const hits = [];
        for (const log of logs?.values() ?? []) {
          for (const p of log.sortedPoints()) {
            const n = new Set(p.copies.map((c) => c.gatewayId).filter(Boolean)).size;
            if (n >= minGateways) hits.push(p.sequence);
          }
        }
        base.expected = exp.sequences;
        base.actual = hits.sort((a, b) => a - b);
        base.pass = exp.sequences.every((s) => hits.includes(s));
        return base;
      }

      case "coordinate_revisit": {
        const reports = service.coordinateRevisitReport(exp.deviceId, exp.epsM ?? 5);
        const hit = reports.find((r) => Math.abs(r.x - exp.x) <= (exp.toleranceM ?? 1) && Math.abs(r.y - exp.y) <= (exp.toleranceM ?? 1));
        base.expected = { minVisits: exp.minVisits, sequences: exp.sequences ?? null };
        base.actual = hit ? { collapsedVisits: hit.collapsedVisits, sequences: hit.sequences } : null;
        base.pass = !!hit && hit.collapsedVisits >= exp.minVisits &&
          (!exp.sequences || exp.sequences.every((s) => hit.sequences.includes(s)));
        return base;
      }

      case "alarm_count": {
        const alarms = [...service.alarms.values()].filter((a) => !exp.deviceId || a.deviceId === exp.deviceId);
        const filtered = exp.status ? alarms.filter((a) => a.status === exp.status) : alarms;
        base.expected = exp.count;
        base.actual = filtered.length;
        base.pass = filtered.length === exp.count;
        return base;
      }

      case "alarm": {
        const alarm = exp.alarmId ? service.alarms.get(exp.alarmId) :
          [...service.alarms.values()].find((a) => a.deviceId === exp.deviceId && a.zoneId === exp.zoneId);
        base.expected = {
          version: exp.version ?? null,
          status: exp.status ?? null,
          detection: exp.detection ?? null,
          acknowledged: exp.acknowledged ?? null,
        };
        base.actual = alarm ? {
          version: alarm.basisVersion,
          status: alarm.status,
          detection: alarm.detection,
          acknowledged: alarm.status === "acknowledged",
        } : null;
        base.pass =
          !!alarm &&
          (exp.version === undefined || alarm.basisVersion === exp.version) &&
          (exp.status === undefined || alarm.status === exp.status) &&
          (exp.detection === undefined || alarm.detection === exp.detection) &&
          (exp.acknowledged === undefined || (alarm.status === "acknowledged") === exp.acknowledged);
        return base;
      }

      case "item_status": {
        const item = service.items.get(exp.itemId);
        base.expected = exp.status;
        base.actual = item?.status ?? null;
        base.pass = item?.status === exp.status;
        return base;
      }

      case "open_item_codes": {
        const codes = [...service.items.values()].filter((i) => i.status === "open").map((i) => i.code);
        base.expected = exp.codes;
        base.actual = [...new Set(codes)];
        base.pass = exp.codes.every((c) => codes.includes(c));
        return base;
      }

      case "no_open_blocking_items": {
        const items = [...service.items.values()].filter(
          (i) => i.status === "open" && i.severity === "blocking" && (!exp.deviceId || i.deviceId === exp.deviceId),
        );
        base.expected = 0;
        base.actual = items.length;
        base.pass = items.length === 0;
        base.detail = items.map((i) => ({ id: i.id, code: i.code }));
        return base;
      }

      case "naive_lost_points": {
        const baselines = service.naiveBaseline(exp.deviceId) ?? [];
        const lost = baselines.reduce((n, b) => n + b.lostCount, 0);
        base.expected = { minLost: exp.minLost };
        base.actual = baselines;
        base.pass = lost >= exp.minLost;
        return base;
      }

      case "late_evidence_merged": {
        // 某条迟到 eventId 必须已作为副本进入规范轨迹，或出现在配置生效回执中
        const eventId = exp.eventId;
        let found = false;
        for (const logs of service.tracksByDevice.values()) {
          for (const log of logs.values()) {
            for (const p of log.sortedPoints()) {
              if (p.copies.some((c) => c.eventId === eventId)) found = true;
            }
          }
        }
        if (!found) {
          for (const tl of service.configTimeline.values()) {
            if (tl.some((e) => e.ackEventIds.includes(eventId))) found = true;
          }
        }
        base.expected = true;
        base.actual = found;
        base.pass = found;
        return base;
      }

      default:
        base.pass = false;
        base.actual = `未知 check：${exp.check}`;
        return base;
    }
  } catch (err) {
    base.pass = false;
    base.actual = `断言执行异常：${err.message}`;
    return base;
  }
}

export function runExpectations(service, pack) {
  const results = (pack.expectations ?? []).map((exp) => evaluateExpectation(service, exp));
  const passed = results.filter((r) => r.pass).length;
  return {
    total: results.length,
    passed,
    failed: results.length - passed,
    ok: results.every((r) => r.pass) && (service.ingestErrors?.length ?? 0) === 0,
    results,
  };
}
