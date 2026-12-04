#!/usr/bin/env node
import process from "node:process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readPack, listPackFiles, resolvePackPath } from "./core/scenario-loader.mjs";
import { ReplayRunner, buildTextReport } from "./core/replay-runner.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const fixturesDir = path.join(repoRoot, "fixtures");

function printUsage() {
  console.log(`港区终端登记 / 网关接管 / 轨迹归并 / 配置同步 —— 本地合成回放

用法：
  node src/replay-cli.mjs [场景包路径或文件名] [--json] [--list]

默认场景：fixtures/port-alpha-dual-gateway.json
  --list   列出 fixtures 目录下可用场景包
  --json   输出机器可读的验证报告 JSON
  --help   显示本帮助

退出码：所有期望通过且无摄入错误为 0，否则为 1。`);
}

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  printUsage();
  process.exit(0);
}
if (args.includes("--list")) {
  for (const f of listPackFiles(fixturesDir)) {
    console.log(`${f.file}\t${f.schema}\t${f.title}`);
  }
  process.exit(0);
}

const asJson = args.includes("--json");
const positional = args.find((a) => !a.startsWith("--"));
const input = positional ?? path.join(fixturesDir, "port-alpha-dual-gateway.json");
const packPath = resolvePackPath(input, { cwd: process.cwd(), fixturesDir });

let pack;
try {
  pack = readPack(packPath);
} catch (err) {
  console.error(`无法读取场景包 ${packPath}：${err.message}`);
  process.exit(2);
}

let runner;
try {
  runner = new ReplayRunner(pack);
} catch (err) {
  console.error(err.message);
  process.exit(2);
}

const report = runner.runAll();

if (asJson) {
  const out = {
    packPath,
    report,
    textReport: buildTextReport({ pack, report, service: runner.service }),
    snapshot: runner.service.snapshot(),
  };
  console.log(JSON.stringify(out, null, 2));
  process.exit(report.ok ? 0 : 1);
}

console.log(buildTextReport({ pack, report, service: runner.service }));
process.exit(report.ok ? 0 : 1);
