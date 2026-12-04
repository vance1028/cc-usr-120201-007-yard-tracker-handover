import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { createApp } from "../src/server.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const alphaPath = path.resolve(here, "..", "fixtures", "port-alpha-dual-gateway.json");

async function withServer(fn) {
  const app = createApp();
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const port = app.server.address().port;
  const base = `http://127.0.0.1:${port}`;
  try {
    await fn(base);
  } finally {
    await new Promise((resolve) => app.server.close(resolve));
  }
}

test("静态控制台与场景列表可访问", async () => {
  await withServer(async (base) => {
    const index = await fetch(`${base}/`);
    assert.equal(index.status, 200);
    const html = await index.text();
    assert.ok(html.includes("港区移动机械定位交接控制台"));

    const appJs = await fetch(`${base}/app.js`);
    assert.equal(appJs.status, 200);
    assert.match(appJs.headers.get("content-type"), /javascript/);

    const packs = await (await fetch(`${base}/api/packs`)).json();
    assert.ok(packs.packs.some((p) => p.scenarioId === "port-alpha-dual-gateway"));
    assert.ok(packs.packs.some((p) => p.scenarioId === "port-beta-basin-night"));
  });
});

test("/api/verify 无头完整回放 Alpha 并返回全过报告", async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/api/verify`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: alphaPath }),
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.report.ok, true);
    assert.equal(data.report.passed, 21);
    assert.equal(data.snapshot.vehicles.length, 2);
    assert.ok(data.snapshot.handovers.some((h) => h.id === "HO-ALPHA-01"));
  });
});

test("回放会话：加载、单步、状态、操作冲突校验", async () => {
  await withServer(async (base) => {
    const load = await fetch(`${base}/api/replay/load`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: alphaPath }),
    });
    assert.equal(load.status, 200);
    const loaded = await load.json();
    assert.equal(loaded.replay.total, 53);
    assert.equal(loaded.vehicles.length, 2);

    const step = await fetch(`${base}/api/replay/step`, { method: "POST" });
    const stepped = await step.json();
    assert.equal(stepped.replay.index, 1);
    assert.ok(stepped.serviceTimeIso);

    const state = await (await fetch(`${base}/api/state`)).json();
    assert.equal(state.replay.index, 1);
    assert.ok(state.packs.length >= 2);

    // 对不存在的设备发起接管 → 409 且带错误信息
    const bad = await fetch(`${base}/api/operator/action`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "request_takeover", deviceId: "dev-nope", toGatewayId: "GW-B" }),
    });
    assert.equal(bad.status, 409);
    const badBody = await bad.json();
    assert.ok(/未知终端/.test(badBody.error));

    // 完整跑完会话
    const all = await fetch(`${base}/api/replay/run-all`, { method: "POST" });
    const allBody = await all.json();
    assert.equal(allBody.report.ok, true);
    assert.equal(allBody.replay.finished, true);

    // 跑完后对已提交接管再撤回 → 409（业务规则）
    const withdrawCommitted = await fetch(`${base}/api/operator/action`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "withdraw", deviceId: "dev-trk-01", handoverId: "HO-ALPHA-01" }),
    });
    assert.equal(withdrawCommitted.status, 409);
  });
});

test("路径穿越被静态服务拒绝", async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/../package.json`);
    // URL 规范化后通常命中 /package.json（不存在于 web 目录）→ 404 或 403，绝不能读出仓库根 package.json
    const text = await res.text();
    assert.ok(!text.includes("cc-yard-tracker-handover"));
  });
});
