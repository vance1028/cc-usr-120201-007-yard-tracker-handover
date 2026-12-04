import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PortService } from "./core/PortService.mjs";
import { ReplayRunner } from "./core/replay-runner.mjs";
import { listPackFiles, resolvePackPath, readPack } from "./core/scenario-loader.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(here, "..");
export const WEB_DIR = path.join(here, "web");
export const FIXTURES_DIR = path.join(REPO_ROOT, "fixtures");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  res.end(body);
}

function readJsonBody(req, { limitBytes = 4 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(new Error("请求体过大"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch (err) {
        reject(new Error(`JSON 解析失败：${err.message}`));
      }
    });
    req.on("error", reject);
  });
}

/** 回放会话：持有 ReplayRunner 与播放定时器。 */
class ReplaySession {
  constructor(pack, packPath) {
    this.pack = pack;
    this.packPath = packPath;
    this.runner = new ReplayRunner(pack);
    this.timer = null;
    this.speedSimMs = 120_000; // 每个 200ms 真实 tick 推进的虚拟毫秒
  }

  stopTimer() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  play() {
    this.stopTimer();
    this.runner.playing = true;
    this.timer = setInterval(() => {
      try {
        this.runner.pumpTo(this.runner.cursor + this.speedSimMs);
        if (this.runner.finished) this.stopTimer();
      } catch {
        this.stopTimer();
      }
    }, 200);
    this.timer.unref?.();
  }
}

export function createApp(options = {}) {
  const webDir = options.webDir ?? WEB_DIR;
  const fixturesDir = options.fixturesDir ?? FIXTURES_DIR;
  const liveService = new PortService();
  /** @type {ReplaySession|null} */
  let session = null;
  let opSeq = 0;

  const currentService = () => (session ? session.runner.service : liveService);

  function listAllPacks() {
    const packs = listPackFiles(fixturesDir);
    const generatedDir = path.join(fixturesDir, "generated");
    if (fs.existsSync(generatedDir)) {
      for (const f of listPackFiles(generatedDir)) {
        packs.push({ ...f, file: `generated/${f.file}` });
      }
    }
    return packs;
  }

  function resolvePackInput(input) {
    const raw = typeof input === "string" && input.length ? input : "port-alpha-dual-gateway.json";
    return resolvePackPath(raw, { cwd: process.cwd(), fixturesDir });
  }

  function serveStatic(req, res, pathname) {
    let rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    rel = decodeURIComponent(rel.split("?")[0]);
    const full = path.resolve(webDir, rel);
    if (!full.startsWith(path.resolve(webDir) + path.sep) && full !== path.resolve(webDir)) {
      res.writeHead(403);
      return res.end("Forbidden");
    }
    fs.readFile(full, (err, data) => {
      if (err) {
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
        return res.end("Not found");
      }
      const ext = path.extname(full).toLowerCase();
      res.writeHead(200, { "content-type": MIME[ext] ?? "application/octet-stream" });
      res.end(data);
    });
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    const p = url.pathname;
    const method = req.method;

    try {
      // ------------------------------------------------------------ 状态
      if (p === "/api/state" && method === "GET") {
        const service = currentService();
        return sendJson(res, 200, {
          ...service.snapshot(),
          replay: session ? session.runner.progress() : null,
          packs: listAllPacks().map(({ file, title, scenarioId, schema }) => ({ file, title, scenarioId, schema })),
        });
      }

      if (p === "/api/packs" && method === "GET") {
        return sendJson(res, 200, { packs: listAllPacks() });
      }

      // ------------------------------------------------------------ 场景验证（无头完整回放）
      if (p === "/api/verify" && method === "POST") {
        const body = await readJsonBody(req);
        const packPath = resolvePackInput(body.path);
        if (!fs.existsSync(packPath)) return sendJson(res, 404, { error: `场景包不存在：${packPath}` });
        const pack = readPack(packPath);
        const runner = new ReplayRunner(pack);
        const report = runner.runAll();
        return sendJson(res, 200, { packPath, report, snapshot: runner.service.snapshot() });
      }

      // ------------------------------------------------------------ 回放会话控制
      if (p === "/api/replay/load" && method === "POST") {
        const body = await readJsonBody(req);
        const packPath = resolvePackInput(body.path);
        if (!fs.existsSync(packPath)) return sendJson(res, 404, { error: `场景包不存在：${packPath}` });
        const pack = readPack(packPath);
        session?.stopTimer();
        session = new ReplaySession(pack, packPath);
        const service = session.runner.service;
        return sendJson(res, 200, {
          ...service.snapshot(),
          replay: session.runner.progress(),
        });
      }

      if (p === "/api/replay/play" && method === "POST") {
        if (!session) return sendJson(res, 409, { error: "尚未加载场景包" });
        const body = await readJsonBody(req).catch(() => ({}));
        if (Number.isFinite(Number(body.speedSimMs))) session.speedSimMs = Number(body.speedSimMs);
        session.play();
        return sendJson(res, 200, { replay: session.runner.progress() });
      }

      if (p === "/api/replay/pause" && method === "POST") {
        session?.stopTimer();
        if (session) session.runner.playing = false;
        return sendJson(res, 200, { replay: session?.runner.progress() ?? null });
      }

      if (p === "/api/replay/step" && method === "POST") {
        if (!session) return sendJson(res, 409, { error: "尚未加载场景包" });
        session.stopTimer();
        session.runner.playing = false;
        session.runner.stepNext();
        session.runner.service.tick(session.runner.cursor);
        return sendJson(res, 200, {
          ...session.runner.service.snapshot(),
          replay: session.runner.progress(),
        });
      }

      if (p === "/api/replay/reset" && method === "POST") {
        if (!session) return sendJson(res, 409, { error: "尚未加载场景包" });
        const { pack, packPath, speedSimMs } = session;
        session.stopTimer();
        session = new ReplaySession(pack, packPath);
        session.speedSimMs = speedSimMs;
        return sendJson(res, 200, {
          ...session.runner.service.snapshot(),
          replay: session.runner.progress(),
        });
      }

      if (p === "/api/replay/run-all" && method === "POST") {
        if (!session) return sendJson(res, 409, { error: "尚未加载场景包" });
        session.stopTimer();
        const report = session.runner.runAll();
        return sendJson(res, 200, { report, replay: session.runner.progress(), snapshot: session.runner.service.snapshot() });
      }

      // ------------------------------------------------------------ 调度员操作（与回放脚本同一入口）
      if (p === "/api/operator/action" && method === "POST") {
        const body = await readJsonBody(req);
        const service = currentService();
        opSeq += 1;
        const virtualIso = service.nowMs ? new Date(service.nowMs).toISOString() : new Date().toISOString();
        const record = {
          eventId: `api-op-${Date.now()}-${opSeq}`,
          messageId: `api-op-msg-${opSeq}`,
          deviceId: body.deviceId ?? null,
          type: "operator_action",
          observedAt: body.at ?? virtualIso,
          receivedAt: body.at ?? virtualIso,
          payload: { ...body, by: body.by ?? "调度员（控制台）" },
        };
        try {
          service.ingest(record);
        } catch (err) {
          return sendJson(res, 409, { error: err.message });
        }
        return sendJson(res, 200, { ...service.snapshot(), replay: session?.runner.progress() ?? null });
      }

      // ------------------------------------------------------------ 实时记录入口（未来网关适配器）
      if (p === "/api/ingest" && method === "POST") {
        const body = await readJsonBody(req);
        const records = Array.isArray(body.records) ? body.records : [body];
        const service = currentService();
        const results = [];
        for (const record of records) {
          try {
            results.push(service.ingest(record));
          } catch (err) {
            results.push({ error: err.message, eventId: record?.eventId });
          }
        }
        return sendJson(res, 200, { results, snapshot: service.snapshot() });
      }

      // ------------------------------------------------------------ 安全部门发布配置
      if (p === "/api/config/releases" && method === "POST") {
        const body = await readJsonBody(req);
        const service = currentService();
        if (session && service.nowMs && !body.issuedAt) {
          body.issuedAt = new Date(service.nowMs).toISOString();
        }
        const rel = service.publishConfigRelease(body);
        return sendJson(res, 200, { release: rel, snapshot: service.snapshot() });
      }

      // ------------------------------------------------------------ 静态资源
      if (method === "GET" && !p.startsWith("/api/")) {
        return serveStatic(req, res, p);
      }

      return sendJson(res, 404, { error: `未知路由：${method} ${p}` });
    } catch (err) {
      return sendJson(res, 500, { error: err.message, stack: process.env.NODE_ENV === "test" ? err.stack : undefined });
    }
  });

  return {
    server,
    getSession: () => session,
    currentService,
  };
}

export function startServer(options = {}) {
  const port = Number(options.port ?? process.env.PORT ?? 8123);
  const host = options.host ?? process.env.HOST ?? "127.0.0.1";
  const app = createApp(options);
  app.server.listen(port, host, () => {
    const addr = app.server.address();
    console.log(`港区终端交接服务已启动：http://${host}:${addr.port}`);
    console.log(`场景包目录：${FIXTURES_DIR}`);
    console.log("回放 CLI：npm run replay -- fixtures/port-alpha-dual-gateway.json");
  });
  return app;
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : null;
if (invokedPath && import.meta.url === pathToFileURL(invokedPath).href) {
  startServer();
}
