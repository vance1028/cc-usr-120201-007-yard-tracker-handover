import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { readPack, validatePack } from "../src/core/scenario-loader.mjs";
import { ReplayRunner } from "../src/core/replay-runner.mjs";
import { buildPack } from "../src/generate-scenario.mjs";
import { readFixture, validateFixture } from "../src/fixture-validator.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.resolve(here, "..", "fixtures");

function runFixture(file) {
  const pack = readPack(path.join(fixtures, file));
  const errors = validatePack(pack);
  assert.deepEqual(errors, [], `场景包结构校验失败：${file}\n${errors.join("\n")}`);
  const runner = new ReplayRunner(pack);
  const report = runner.runAll();
  return { pack, runner, report };
}

test("Alpha 旗舰场景：21 条期望全部通过（双网关/接管/离线/配置更新/归并）", () => {
  const { report } = runFixture("port-alpha-dual-gateway.json");
  assert.equal(report.ok, true, report.results.filter((r) => !r.pass).map((r) => `${r.id}: ${JSON.stringify(r.actual)}`).join("\n"));
  assert.equal(report.failed, 0);
  assert.equal(report.passed, 21);
  assert.equal(report.ingestErrors.length, 0);
});

test("Beta 换套输入场景：25 条期望全部通过且终态为暂缓接单", () => {
  const { report, runner } = runFixture("port-beta-basin-night.json");
  assert.equal(report.ok, true, report.results.filter((r) => !r.pass).map((r) => `${r.id}: ${JSON.stringify(r.actual)}`).join("\n"));
  const verdict = runner.service.evaluateVehicle("V-B7788", Date.parse("2026-12-02T22:00:00Z"));
  assert.equal(verdict.eligible, false);
  assert.ok(verdict.reasons.some((r) => r.code === "config-pending"));
  assert.ok(verdict.reasons.some((r) => r.code === "boundary-alarm-unack"));
});

test("既有契约资料包 scenario.json 仍通过结构校验（v1 输入边界不被破坏）", () => {
  const fixture = readFixture(path.join(fixtures, "scenario.json"));
  assert.deepEqual(validateFixture(fixture), []);
});

test("生成器在多个种子/车队规模下产出可验证通过的场景包", () => {
  for (const [seed, vehicles] of [[1, 2], [42, 3], [7, 4]]) {
    const pack = buildPack({ seed, vehicleCount: vehicles });
    const errors = validatePack(pack);
    assert.deepEqual(errors, [], `seed=${seed} 校验错误：${errors.join("; ")}`);
    const runner = new ReplayRunner(pack);
    const report = runner.runAll();
    assert.equal(report.ok, true, `seed=${seed} 失败：${report.results.filter((r) => !r.pass).map((r) => r.id).join(",")}`);
    assert.equal(report.ingestErrors.length, 0);
  }
});

test("Alpha 报告包含朴素基线对比与往返保留证据", () => {
  const { runner } = runFixture("port-alpha-dual-gateway.json");
  const naive = runner.service.naiveBaseline("dev-trk-01")[0];
  assert.ok(naive.lostCount >= 8);
  const revisits = runner.service.coordinateRevisitReport("dev-trk-01");
  const w = revisits.find((r) => r.x === 760 && r.y === 520);
  assert.ok(w && w.collapsedVisits === 3);
});
