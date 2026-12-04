/* 港区交接控制台前端：零依赖原生 JS。轮询 /api/state 渲染，操作走 /api/operator/action。 */
"use strict";

const $ = (sel) => document.querySelector(sel);
const esc = (v) =>
  String(v ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function pad2(n) { return String(n).padStart(2, "0"); }
function clockMs(ms) {
  if (ms === null || ms === undefined || Number.isNaN(ms)) return "--:--:--";
  const d = new Date(ms);
  return `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`;
}
function clockIso(iso) { return iso ? clockMs(Date.parse(iso)) : "--:--:--"; }
function durationLabel(ms) {
  if (ms == null) return "-";
  const s = Math.round(ms / 1000);
  if (s >= 3600) return `${Math.floor(s / 3600)}h${pad2(Math.floor((s % 3600) / 60))}m`;
  if (s >= 60) return `${Math.floor(s / 60)}m${pad2(s % 60)}s`;
  return `${s}s`;
}

let S = null;
let packs = [];
let selectedDevice = null;
let mapHit = [];
let mapView = null;
let toastTimer = null;

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { "content-type": "application/json" },
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function toast(msg, isError = false) {
  const el = $("#toast");
  el.textContent = msg;
  el.classList.toggle("toast-error", isError);
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 3600);
}

const DECISION_META = {
  dispatchable: { label: "可接单", cls: "badge-ok" },
  hold: { label: "暂缓接单", cls: "badge-hold" },
  "not-started": { label: "班次未开始", cls: "badge-gray" },
  expired: { label: "班次已结束", cls: "badge-gray" },
  closed: { label: "班次已关闭", cls: "badge-gray" },
};

function verdictBadge(v) {
  const d = v?.verdict?.decision;
  const meta = DECISION_META[d] ?? { label: d ?? "-", cls: "badge-gray" };
  return `<span class="badge ${meta.cls}"><span class="b-dot"></span>${meta.label}</span>`;
}

function gatewayColor(gwId) {
  const gw = S?.gateways?.find((g) => g.id === gwId);
  return gw?.color ?? "#64748b";
}

// ---------------------------------------------------------------- 数据加载

async function loadPacks() {
  const data = await api("/api/packs");
  packs = data.packs ?? [];
  const sel = $("#packSelect");
  sel.innerHTML = packs
    .map((p) => `<option value="${esc(p.path)}">${esc(p.title || p.file)} <span style="opacity:.6">[${esc(p.file)}]</span></option>`)
    .join("");
}

async function loadPack(path, autoplay = false) {
  const data = await api("/api/replay/load", { method: "POST", body: { path } });
  S = data;
  if (!selectedDevice || !S.vehicles.some((v) => v.deviceId === selectedDevice)) {
    selectedDevice = S.vehicles[0]?.deviceId ?? null;
  }
  renderAll();
  if (autoplay) {
    await api("/api/replay/play", { method: "POST", body: { speedSimMs: Number($("#speedSelect").value) } });
  }
}

async function refresh() {
  try {
    S = await api("/api/state");
    if (!selectedDevice || !S.vehicles.some((v) => v.deviceId === selectedDevice)) {
      selectedDevice = S.vehicles[0]?.deviceId ?? null;
    }
    renderAll();
  } catch (err) {
    // 轮询失败不打断页面
    console.warn("state refresh failed", err);
  }
}

// ---------------------------------------------------------------- 渲染总入口

function renderAll() {
  if (!S) return;
  renderClock();
  renderTiles();
  renderFleet();
  renderActionPanel();
  renderDetail();
  renderItems();
  renderAudit();
  renderLegend();
  renderMap();
  renderTimeline();
}

function renderClock() {
  $("#clock").textContent = S.serviceTimeIso ? `${clockIso(S.serviceTimeIso)} UTC` : "—";
  const r = S.replay;
  $("#progress").textContent = r ? `${r.index}/${r.total}` : `${S.recordCount ?? 0} 条记录`;
  const stateEl = $("#playState");
  if (!r) {
    stateEl.innerHTML = `<span class="dot dot-idle"></span>实时模式（空服务）`;
  } else if (r.finished) {
    stateEl.innerHTML = `<span class="dot dot-done"></span>回放完成`;
  } else if (r.playing) {
    stateEl.innerHTML = `<span class="dot dot-playing"></span>播放中`;
  } else {
    stateEl.innerHTML = `<span class="dot dot-paused"></span>已暂停`;
  }
  $("#packTitle").textContent = S.packTitle ? `${S.packTitle}（${S.packId}）` : "未加载场景包";
  $("#timelineDevice").textContent = selectedDevice ? `设备 ${selectedDevice}` : "";
}

function renderTiles() {
  const vs = S.vehicles ?? [];
  const eligible = vs.filter((v) => v.verdict?.eligible).length;
  const blocking = (S.items ?? []).filter((i) => i.status === "open" && i.severity === "blocking").length;
  const openAlarms = (S.alarms ?? []).filter((a) => a.status === "open").length;
  const handoversActive = (S.handovers ?? []).filter((h) => h.status === "active").length;
  $("#tiles").innerHTML = `
    <div class="tile tile-info"><span class="tile-label">登记车辆 / 终端</span><span class="tile-value">${vs.length}</span><span class="tile-sub">设备身份不可复用，班次独立有效期</span></div>
    <div class="tile ${eligible === vs.length ? "t-ok" : "t-bad"}"><span class="tile-label">当前可接下一单</span><span class="tile-value">${eligible}/${vs.length}</span><span class="tile-sub">${vs.length - eligible} 台暂缓（含事项/授权/网关）</span></div>
    <div class="tile ${blocking ? "t-bad" : "t-ok"}"><span class="tile-label">未闭合阻断事项</span><span class="tile-value">${blocking}</span><span class="tile-sub">接管 / 配置 / 告警 / 迟到回执</span></div>
    <div class="tile ${openAlarms ? "t-warn" : "t-ok"}"><span class="tile-label">未确认越界告警</span><span class="tile-value">${openAlarms}</span><span class="tile-sub">进行中接管 ${handoversActive} 单</span></div>`;
}

function renderFleet() {
  const body = $("#fleetBody");
  body.innerHTML = (S.vehicles ?? []).map((v) => {
    const gw = S.gateways.find((g) => g.id === v.responsibleGatewayId);
    const gwHtml = v.responsibleGatewayId
      ? `<span class="gw-pill"><span class="gw-dot" style="background:${gw?.color ?? "#999"}"></span>${esc(v.responsibleGatewayId)}${gw?.status === "offline" ? ' <span class="gw-off">离线</span>' : ""}</span>`
      : '<span class="muted">无</span>';
    const cfg = v.effectiveConfig
      ? `<span class="config-v config-effective">${esc(v.effectiveConfig.version)}</span>`
      : '<span class="muted">无生效</span>';
    const plan = v.latestPlannedConfig && v.latestPlannedConfig.version !== v.effectiveConfig?.version
      ? `<div class="config-planned" title="后台计划版本，尚未在终端生效">计划 ${esc(v.latestPlannedConfig.version)}</div>`
      : "";
    const missing = v.coverage?.missingSequences?.length ?? 0;
    const gaps = v.coverage?.gapCount ?? 0;
    const gapHtml = missing || gaps
      ? `<span class="gap-chip">缺序 ${missing}</span><span class="gap-chip">空洞 ${gaps}</span>`
      : '<span class="badge badge-ok">连续</span>';
    return `<tr data-device="${esc(v.deviceId)}" class="${v.deviceId === selectedDevice ? "selected" : ""}">
      <td><div class="plate">${esc(v.plate)}</div><div class="device-id">${esc(v.deviceId)} · ${esc(v.hardwareEpoch ?? "")}</div></td>
      <td><div>${esc(v.driver?.name ?? "-")}</div><div class="device-id">${esc(v.shift?.shiftId ?? "")}<br/>${clockIso(v.shift?.startsAt)}–${clockIso(v.shift?.endsAt)}</div></td>
      <td>${gwHtml}</td>
      <td>${cfg}${plan}</td>
      <td>${gapHtml}</td>
      <td>${v.blockingItemCount ? `<span class="badge badge-hold">${v.blockingItemCount} 阻断</span>` : `<span class="badge badge-ok">${v.openItemCount || 0} 提示</span>`}</td>
      <td>${verdictBadge(v)}</td>
    </tr>`;
  }).join("");
}

// ---------------------------------------------------------------- 操作面板

function selectedVehicle() {
  return S.vehicles.find((v) => v.deviceId === selectedDevice) ?? null;
}

function renderActionPanel() {
  const panel = $("#actionPanel");
  const v = selectedVehicle();
  if (!v) { panel.innerHTML = '<p class="muted">先在上方选择一台车辆。</p>'; return; }
  const activeHo = (S.handovers ?? []).find((h) => h.deviceId === selectedDevice && h.status === "active");
  const gwOptions = (S.gateways ?? [])
    .filter((g) => g.id !== v.responsibleGatewayId)
    .map((g) => `<option value="${esc(g.id)}">${esc(g.id)} · ${esc(g.name)}${g.status === "offline" ? "（离线）" : ""}</option>`)
    .join("");
  panel.innerHTML = `
    <div class="action-row">
      <select id="targetGwSelect" aria-label="目标网关">${gwOptions || '<option value="">无其他网关</option>'}</select>
      <button class="btn btn-primary btn-sm" data-act="request-takeover" ${activeHo || !gwOptions ? "disabled" : ""}>发起接管</button>
    </div>
    <div class="action-row">
      <button class="btn btn-warn btn-sm" data-act="withdraw" ${activeHo ? "" : "disabled"}>撤回当前接管</button>
      <button class="btn btn-accent btn-sm" data-act="manual-confirm" ${activeHo ? "" : "disabled"}>人工确认接管</button>
    </div>
    <div class="action-hint">${activeHo
      ? `进行中：<b>${esc(activeHo.id)}</b> ${esc(activeHo.fromGatewayId)} → ${esc(activeHo.toGatewayId)}（阶段 ${activeHo.phase}）。撤回保持旧网关负责；人工确认会记录豁免依据。`
      : `当前负责网关 <b>${esc(v.responsibleGatewayId ?? "—")}</b>。双网关同时听到不等于归属切换，接管需新区稳定联系证明。`}</div>`;
}

// ---------------------------------------------------------------- 详情

function renderDetail() {
  const body = $("#detailBody");
  const v = selectedVehicle();
  if (!v) { body.innerHTML = '<p class="muted">选择车辆后展示登记身份、有效期、配置版本与覆盖缺口。</p>'; return; }

  const verdict = v.verdict;
  const ho = (S.handovers ?? []).filter((h) => h.deviceId === selectedDevice).at(-1);
  const alarms = (S.alarms ?? []).filter((a) => a.deviceId === selectedDevice);
  const cov = v.coverage;

  const zoneChips = (v.allowedZones ?? []).map((g) => {
    const z = S.zones.find((z2) => z2.id === g.zoneId);
    return `<span class="chip chip-blue" title="有效期 ${clockIso(g.validFrom)} – ${clockIso(g.validTo)} UTC">${esc(z?.name ?? g.zoneId)} <span class="muted">${clockIso(g.validFrom).slice(0, 5)}–${clockIso(g.validTo).slice(0, 5)}</span></span>`;
  }).join("");

  const gapRows = (cov?.gaps ?? []).map((g) => `<li><span class="t-time">${clockMs(g.fromAt)}→${clockMs(g.toAt)}</span>${g.type === "missing-sequence" ? `序号 ${g.fromSequence}→${g.toSequence} 缺 ${g.missingCount} 个` : `时间空洞 ${durationLabel(g.durationMs)}`}</li>`).join("");

  const gwCovRows = (cov?.gatewayCoverage ?? []).map((g) =>
    `<div class="kv-grid" style="grid-template-columns:110px 1fr"><span class="k"><span class="gw-dot" style="background:${gatewayColor(g.gatewayId)}"></span> ${esc(g.gatewayId)}</span><span class="v">${g.pointCount} 点 · 序号 [${g.pointSequences.join(",")}]</span></div>`).join("");

  const naive = v.naiveBaseline?.[0];
  const revisitRows = (v.coordinateRevisits ?? []).map((r) =>
    `<li><span class="t-time">(${r.x},${r.y})</span>同一坐标被 ${r.collapsedVisits} 个序号访问 [${r.sequences.join(",")}]，按真实往返保留</li>`).join("");

  const hoHtml = ho ? `
    <div class="detail-section">
      <div class="detail-title">接管单 ${esc(ho.id)}</div>
      <div class="ho-steps">
        <span class="ho-step done">发起</span><span class="ho-arrow">→</span>
        <span class="ho-step ${ho.probe.satisfied ? "done" : "on"}">稳定探针 ${ho.probe.reports.length} 报</span><span class="ho-arrow">→</span>
        <span class="ho-step ${ho.phase === "drain" || ho.status === "committed" ? "done" : ho.status === "active" ? "on" : ""}">排空窗口</span><span class="ho-arrow">→</span>
        <span class="ho-step ${ho.status === "committed" ? "done" : ho.status === "withdrawn" ? "" : "on"}">${ho.status === "committed" ? "已提交" : ho.status === "withdrawn" ? "已撤回" : "待提交"}</span>
      </div>
      <div class="kv-grid">
        <span class="k">链路</span><span class="v">${esc(ho.fromGatewayName ?? ho.fromGatewayId)} → ${esc(ho.toGatewayName ?? ho.toGatewayId)}</span>
        <span class="k">状态</span><span class="v">${esc(ho.status)}/${esc(ho.phase)}${ho.commit ? ` · 提交原因：<b>${esc(ho.commit.reason)}</b> · 探针证明=${ho.commit.probeProven ? "是" : "否"}` : ""}</span>
        ${ho.drain.oldOfflineAt ? `<span class="k">旧网关离线</span><span class="v" style="color:var(--red)">${clockMs(ho.drain.oldOfflineAt)} UTC</span>` : ""}
        ${ho.drain.completeAt ? `<span class="k">排空回执</span><span class="v" style="color:var(--green)">${clockMs(ho.drain.completeAt)} UTC ${ho.drain.cacheStats ? `· ${esc(JSON.stringify(ho.drain.cacheStats))}` : ""}</span>` : ""}
        ${ho.commit ? `<span class="k">提交时刻</span><span class="v">${clockMs(ho.commit.at)} UTC（${esc(ho.commit.by)}）</span>` : ""}
      </div>
      <ul class="tl-list">${ho.timeline.map((t) => `<li class="t-ho"><span class="t-time">${clockMs(t.at)}</span>${esc(t.type)}${t.detail ? ` — <span class="muted">${esc(t.detail)}</span>` : ""}</li>`).join("")}</ul>
    </div>` : '<p class="muted">本班次尚无接管单。</p>';

  const alarmHtml = alarms.length ? alarms.map((a) => `
    <div class="alarm-row ${a.status === "acknowledged" ? "acked" : ""}">
      <div class="alarm-top">
        <div class="alarm-title">${a.status === "acknowledged" ? "✓" : "⚠"} ${esc(a.zoneName)} <span class="device-id">${esc(a.id)}</span></div>
        ${a.status === "acknowledged"
          ? `<span class="badge badge-ok">已确认 · ${esc(a.ackBy ?? "")}</span>`
          : `<button class="btn btn-sm btn-danger" data-act="ack-alarm" data-id="${esc(a.id)}">确认告警</button>`}
      </div>
      <div class="alarm-meta">依据终端实际生效配置 <b class="config-v config-effective">${esc(a.basisVersion)}</b>（应用于 ${clockMs(a.basisAppliedAt)}）·
        序号 ${a.startSequence}–${a.endSequence} · ${clockMs(a.startAt)} UTC ·
        ${a.detection === "late-reconciliation" ? '<span style="color:var(--orange)">迟到回执补判</span>' : "实时裁决"}
        ${a.handoverId ? ` · 接管窗口 ${esc(a.handoverId)}` : ""}
        ${a.ackNote ? `<br/>确认备注：${esc(a.ackNote)}` : ""}</div>
    </div>`).join("") : '<p class="muted">无越界告警。</p>';

  body.innerHTML = `
    <div class="detail-section">
      <div class="action-row" style="margin-bottom:8px">${verdictBadge(v)}<span class="muted">${esc(verdict?.reasons?.length ? `阻断 ${verdict.reasons.length} 项` : "无阻断原因")}</span></div>
      <div class="kv-grid">
        <span class="k">车牌 / 车辆</span><span class="v"><b>${esc(v.plate)}</b>（${esc(v.vehicleId)} / ${esc(v.kind ?? "")}）</span>
        <span class="k">设备身份</span><span class="v"><span class="tip-mono">${esc(v.deviceId)}</span> · 硬件代际 ${esc(v.hardwareEpoch)} · 登记 ${clockIso(S.devices.find((d) => d.id === selectedDevice)?.registeredAt)}</span>
        <span class="k">驾驶人</span><span class="v">${esc(v.driver?.name)} <span class="muted">${clockIso(v.driver?.validFrom)} – ${clockIso(v.driver?.validTo)} UTC</span></span>
        <span class="k">作业班次</span><span class="v">${esc(v.shift?.shiftId)} · ${clockIso(v.shift?.startsAt)} – ${clockIso(v.shift?.endsAt)} UTC</span>
        <span class="k">负责网关</span><span class="v">${esc(v.responsibleGatewayId ?? "—")} · ${esc(v.responsibleGatewayName ?? "")}</span>
        <span class="k">实际配置</span><span class="v"><span class="config-v config-effective">${esc(v.effectiveConfig?.version ?? "尚无 applied")}</span> <span class="muted">应用于 ${v.effectiveConfig ? clockMs(v.effectiveConfig.appliedAt) : "-"} UTC</span></span>
        <span class="k">后台计划</span><span class="v"><span class="config-v config-planned">${esc(v.latestPlannedConfig?.version ?? "无")}</span> <span class="muted">发布 ${v.latestPlannedConfig ? clockMs(v.latestPlannedConfig.issuedAt) : "-"} UTC（计划不冒充生效）</span></span>
      </div>
      <div class="detail-title" style="margin-top:8px">允许区域（独立有效期）</div>
      <div class="chip-row">${zoneChips}</div>
    </div>

    <div class="detail-section">
      <div class="detail-title">轨迹覆盖归并</div>
      <div class="kv-grid">
        <span class="k">规范点 / 副本</span><span class="v">${cov?.pointCount ?? 0} 点 / ${cov?.copyCount ?? 0} 条接收副本</span>
        <span class="k">序号区间</span><span class="v">[${cov?.sequenceMin ?? "-"} .. ${cov?.sequenceMax ?? "-"}] · 路径约 ${cov?.pathLengthM ?? 0} m</span>
        <span class="k">双网关观测</span><span class="v">[${(cov?.dualSequences ?? []).join(", ") || "无"}]</span>
        <span class="k">朴素基线对比</span><span class="v">只认负责网关 ${esc(naive?.responsibleGatewayId ?? "-")} 会丢失 <b style="color:var(--red)">${naive?.lostCount ?? 0}</b> 点 [${(naive?.lostSequences ?? []).join(",") || "无"}]</span>
      </div>
      <div class="detail-title" style="margin-top:6px">覆盖缺口</div>
      ${gapRows ? `<ul class="tl-list">${gapRows}</ul>` : '<p class="muted">无序号/时间缺口。</p>'}
      <div class="detail-title" style="margin-top:6px">各网关观测</div>
      ${gwCovRows || '<p class="muted">暂无</p>'}
      ${revisitRows ? `<div class="detail-title" style="margin-top:6px">往返（坐标去重会误折叠）</div><ul class="tl-list">${revisitRows}</ul>` : ""}
    </div>

    ${hoHtml}

    <div class="detail-section">
      <div class="detail-title">越界告警（按终端实际生效版本裁决）</div>
      ${alarmHtml}
    </div>`;
}

// ---------------------------------------------------------------- 事项 / 审计

function renderItems() {
  const wrap = $("#itemsList");
  $("#itemCountBadge").textContent = (S.items ?? []).filter((i) => i.status === "open").length;
  wrap.innerHTML = (S.items ?? []).map((i) => {
    const resolved = i.status !== "open";
    const canClose = i.status === "open";
    const isConfig = i.code === "config-pending";
    return `<div class="item-row sev-${i.severity} ${resolved ? "resolved" : ""}">
      <div class="item-title">${esc(i.title)}</div>
      <div class="item-meta">
        <span class="badge badge-${i.severity === "blocking" ? "hold" : i.severity === "warning" ? "warn" : "info"}">${i.severity}</span>
        <span>${esc(i.code)}</span>
        ${i.deviceId ? `<span>${esc(i.deviceId)}</span>` : ""}
        <span>${clockMs(i.openedAt)}</span>
        ${resolved ? `<span>→ ${esc(i.status)}${i.resolvedBy ? ` · ${esc(i.resolvedBy)}` : ""}</span>` : ""}
      </div>
      ${i.detail ? `<div class="muted" style="margin-bottom:6px;line-height:1.5">${esc(i.detail)}</div>` : ""}
      ${canClose ? `<div class="item-actions">
        <button class="btn btn-sm" data-act="resolve-item" data-id="${esc(i.id)}">确认关闭</button>
        ${isConfig ? `<button class="btn btn-sm btn-warn" data-act="waive-config" data-id="${esc(i.id)}" data-device="${esc(i.deviceId)}" data-config="${esc(i.configId ?? "")}" data-version="${esc(i.version ?? "")}">人工接受未生效风险</button>` : ""}
      </div>` : ""}
    </div>`;
  }).join("") || '<p class="muted">暂无事项。</p>';
}

function renderAudit() {
  $("#auditList").innerHTML = (S.audit ?? []).slice(0, 80).map((a) =>
    `<div class="audit-entry"><span class="a-time">${clockMs(a.at)}</span><span class="a-kind">${esc(a.kind)}</span>${esc(a.message)}${a.detail ? ` <span class="muted">${esc(typeof a.detail === "string" ? a.detail : JSON.stringify(a.detail))}</span>` : ""}</div>`
  ).join("");
}

// ---------------------------------------------------------------- 图例

function renderLegend() {
  const gwItems = (S.gateways ?? []).map((g) =>
    `<span class="legend-item"><span class="legend-swatch" style="background:${g.color}"></span>${esc(g.id)}${g.status === "offline" ? "（离线）" : ""}</span>`).join("");
  $("#legend").innerHTML = `
    ${gwItems}
    <span class="legend-item"><span class="legend-line"></span>归并轨迹</span>
    <span class="legend-item"><span class="legend-swatch" style="background:#fff;border:2px solid #172033;border-radius:50%"></span>多网关共见</span>
    <span class="legend-item"><span class="legend-dash"></span>覆盖缺口</span>
    <span class="legend-item"><span class="legend-swatch" style="background:rgba(185,28,28,.18);border:1.5px solid #b91c1c"></span>生效禁行区</span>
    <span class="legend-item"><span class="legend-swatch" style="background:rgba(180,83,9,.08);border:1.5px dashed #b45309"></span>计划未生效</span>`;
}

// ---------------------------------------------------------------- Canvas 地图

function pointInPolygonLocal(p, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0] ?? ring[i].x, yi = ring[i][1] ?? ring[i].y;
    const xj = ring[j][0] ?? ring[j].x, yj = ring[j][1] ?? ring[j].y;
    if ((yi > p.y) !== (yj > p.y) && p.x < ((xj - xi) * (p.y - yi)) / ((yj - yi) || 1e-9) + xi) inside = !inside;
  }
  return inside;
}

function renderMap() {
  const canvas = $("#map");
  const wrap = canvas.parentElement;
  const dpr = window.devicePixelRatio || 1;
  const w = wrap.clientWidth || 800;
  const h = wrap.clientHeight || 460;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  mapHit = [];

  const v = selectedVehicle();
  const deviceId = selectedDevice;
  const groups = deviceId ? (S.tracks?.[deviceId] ?? []) : [];
  const allPoints = groups.flatMap((g) => g.points);

  // 世界范围
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const eat = (x, y) => { if (x == null || y == null) return; minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y); };
  for (const z of S.zones ?? []) for (const pt of z.polygon ?? []) eat(pt[0] ?? pt.x, pt[1] ?? pt.y);
  for (const g of S.gateways ?? []) if (g.position) eat(g.position.x, g.position.y);
  for (const p of allPoints) eat(p.x, p.y);
  if (!Number.isFinite(minX)) { minX = 0; minY = 0; maxX = 1000; maxY = 1000; }
  const pad = 70;
  const bw = Math.max(1, maxX - minX);
  const bh = Math.max(1, maxY - minY);
  const scale = Math.min((w - pad * 2) / bw, (h - pad * 2) / bh);
  const ox = (w - bw * scale) / 2 - minX * scale;
  const oy = (h - bh * scale) / 2 - minY * scale;
  const X = (x) => x * scale + ox;
  const Y = (y) => y * scale + oy;
  mapView = { scale, ox, oy, w, h };

  const effVer = v?.effectiveConfig?.version;
  const planVer = v?.latestPlannedConfig?.version;
  const effRel = S.configReleases.find((r) => r.version === effVer && (r.targets?.includes(deviceId) ?? true));
  const planRel = S.configReleases.find((r) => r.version === planVer && (r.targets?.includes(deviceId) ?? true));
  const effZoneIds = new Set(effRel?.zones ?? []);
  const planZoneIds = new Set(planRel?.zones ?? []);

  // 背景网格（合成坐标）
  ctx.strokeStyle = "rgba(120,135,160,0.12)";
  ctx.lineWidth = 1;
  const gridStep = 100;
  for (let gx = Math.floor(minX / gridStep) * gridStep; gx <= maxX; gx += gridStep) {
    ctx.beginPath(); ctx.moveTo(X(gx), Y(minY)); ctx.lineTo(X(gx), Y(maxY)); ctx.stroke();
  }
  for (let gy = Math.floor(minY / gridStep) * gridStep; gy <= maxY; gy += gridStep) {
    ctx.beginPath(); ctx.moveTo(X(minX), Y(gy)); ctx.lineTo(X(maxX), Y(gy)); ctx.stroke();
  }

  // 区域
  for (const zone of S.zones ?? []) {
    const ring = zone.polygon ?? [];
    if (ring.length < 3) continue;
    ctx.beginPath();
    ring.forEach((pt, i) => {
      const x = pt[0] ?? pt.x, y = pt[1] ?? pt.y;
      if (i === 0) ctx.moveTo(X(x), Y(y)); else ctx.lineTo(X(x), Y(y));
    });
    ctx.closePath();
    if (zone.kind === "restricted") {
      const effective = effZoneIds.has(zone.id);
      const plannedOnly = !effective && planZoneIds.has(zone.id);
      if (effective) {
        ctx.fillStyle = "rgba(185,28,28,0.10)";
        ctx.strokeStyle = "#b91c1c";
        ctx.lineWidth = 1.8;
        ctx.setLineDash([]);
      } else if (plannedOnly) {
        ctx.fillStyle = "rgba(180,83,9,0.07)";
        ctx.strokeStyle = "#b45309";
        ctx.lineWidth = 1.6;
        ctx.setLineDash([7, 5]);
      } else {
        ctx.fillStyle = "rgba(100,116,139,0.06)";
        ctx.strokeStyle = "#94a3b8";
        ctx.lineWidth = 1.2;
        ctx.setLineDash([4, 4]);
      }
      ctx.fill(); ctx.stroke(); ctx.setLineDash([]);
      const cx = ring.reduce((s, pt) => s + (pt[0] ?? pt.x), 0) / ring.length;
      const cy = ring.reduce((s, pt) => s + (pt[1] ?? pt.y), 0) / ring.length;
      ctx.font = "600 11px sans-serif";
      ctx.textAlign = "center";
      ctx.lineWidth = 3; ctx.strokeStyle = "rgba(255,255,255,0.9)";
      const label = `${zone.name}${effective ? ` · 生效 ${effVer}` : plannedOnly ? ` · 计划 ${planVer} 未生效` : ""}`;
      ctx.strokeText(label, X(cx), Y(cy));
      ctx.fillStyle = effective ? "#b91c1c" : plannedOnly ? "#b45309" : "#64748b";
      ctx.fillText(label, X(cx), Y(cy));
      mapHit.push({ kind: "zone", zone, x: X(cx), y: Y(cy), r: 60 });
    } else {
      ctx.fillStyle = "rgba(203,214,232,0.45)";
      ctx.strokeStyle = "#c2ccdd";
      ctx.lineWidth = 1.2;
      ctx.fill(); ctx.stroke();
      const cx = ring.reduce((s, pt) => s + (pt[0] ?? pt.x), 0) / ring.length;
      const cy = ring.reduce((s, pt) => s + (pt[1] ?? pt.y), 0) / ring.length;
      ctx.font = "600 11px sans-serif";
      ctx.textAlign = "center";
      ctx.lineWidth = 3; ctx.strokeStyle = "rgba(255,255,255,0.85)";
      ctx.strokeText(zone.name, X(cx), Y(cy));
      ctx.fillStyle = "#7a869c";
      ctx.fillText(zone.name, X(cx), Y(cy));
    }
  }

  // 网关覆盖与标记
  for (const g of S.gateways ?? []) {
    if (!g.position) continue;
    const gx = X(g.position.x), gy = Y(g.position.y);
    if (g.coverageRadius) {
      ctx.beginPath();
      ctx.arc(gx, gy, g.coverageRadius * scale, 0, Math.PI * 2);
      ctx.fillStyle = g.color + "0f";
      ctx.fill();
      ctx.strokeStyle = g.color + "66";
      ctx.lineWidth = 1.2;
      ctx.setLineDash([5, 5]);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    const offline = g.status === "offline";
    ctx.beginPath();
    ctx.arc(gx, gy, 9, 0, Math.PI * 2);
    ctx.fillStyle = offline ? "#9aa5b8" : g.color;
    ctx.fill();
    ctx.lineWidth = 2.5; ctx.strokeStyle = "#fff"; ctx.stroke();
    if (offline) {
      ctx.strokeStyle = "#b91c1c"; ctx.lineWidth = 2.4;
      ctx.beginPath(); ctx.moveTo(gx - 5, gy - 5); ctx.lineTo(gx + 5, gy + 5);
      ctx.moveTo(gx + 5, gy - 5); ctx.lineTo(gx - 5, gy + 5); ctx.stroke();
    }
    ctx.font = "700 12px sans-serif";
    ctx.textAlign = "center";
    ctx.lineWidth = 3; ctx.strokeStyle = "rgba(255,255,255,0.92)";
    ctx.strokeText(`${g.id}${offline ? " 离线" : ""}`, gx, gy - 15);
    ctx.fillStyle = offline ? "#6b7588" : "#172033";
    ctx.fillText(`${g.id}${offline ? " 离线" : ""}`, gx, gy - 15);
  }

  // 缺口虚线（在轨迹下层）
  for (const group of groups) {
    const bySeq = new Map(group.points.map((p) => [p.sequence, p]));
    for (const gap of group.coverage.gaps ?? []) {
      const a = bySeq.get(gap.fromSequence);
      const b = bySeq.get(gap.toSequence);
      if (!a || !b) continue;
      ctx.beginPath();
      ctx.moveTo(X(a.x), Y(a.y)); ctx.lineTo(X(b.x), Y(b.y));
      ctx.strokeStyle = "#c2410c"; ctx.lineWidth = 2.2; ctx.setLineDash([7, 5]); ctx.stroke();
      ctx.setLineDash([]);
      const mx = (X(a.x) + X(b.x)) / 2, my = (Y(a.y) + Y(b.y)) / 2;
      ctx.beginPath();
      ctx.moveTo(mx, my - 6); ctx.lineTo(mx + 6, my + 5); ctx.lineTo(mx - 6, my + 5); ctx.closePath();
      ctx.fillStyle = "#c2410c"; ctx.fill();
      mapHit.push({ kind: "gap", gap, x: mx, y: my, r: 12 });
    }
  }

  // 归并轨迹（白色描边打底 + 深色主线）
  for (const group of groups) {
    const pts = group.points.filter((p) => p.x != null);
    if (pts.length < 2) continue;
    const path = () => {
      ctx.beginPath();
      pts.forEach((p, i) => { const px = X(p.x), py = Y(p.y); if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py); });
    };
    path(); ctx.strokeStyle = "rgba(255,255,255,0.85)"; ctx.lineWidth = 6; ctx.lineJoin = "round"; ctx.lineCap = "round"; ctx.stroke();
    path(); ctx.strokeStyle = "#1f2937"; ctx.lineWidth = 2.6; ctx.stroke();
  }

  // 告警段高亮
  for (const a of (S.alarms ?? []).filter((al) => al.deviceId === deviceId)) {
    for (const group of groups) {
      const bySeq = new Map(group.points.map((p) => [p.sequence, p]));
      const seqs = a.pointSequences ?? [];
      const aps = seqs.map((s) => bySeq.get(s)).filter(Boolean);
      if (aps.length >= 2) {
        ctx.beginPath();
        aps.forEach((p, i) => { const px = X(p.x), py = Y(p.y); if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py); });
        ctx.strokeStyle = "rgba(185,28,28,0.55)"; ctx.lineWidth = 6; ctx.lineCap = "round"; ctx.stroke();
      }
      const entry = bySeq.get(a.startSequence);
      if (entry) {
        ctx.beginPath(); ctx.arc(X(entry.x), Y(entry.y), 10, 0, Math.PI * 2);
        ctx.strokeStyle = "#b91c1c"; ctx.lineWidth = 2.4; ctx.stroke();
        const lx = X(entry.x), ly = Y(entry.y) - 20;
        ctx.font = "700 11px sans-serif"; ctx.textAlign = "center";
        const txt = `告警·${a.zoneName}`;
        const tw = ctx.measureText(txt).width + 12;
        ctx.fillStyle = "rgba(185,28,28,0.95)";
        roundRect(ctx, lx - tw / 2, ly - 12, tw, 18, 5); ctx.fill();
        ctx.fillStyle = "#fff"; ctx.fillText(txt, lx, ly + 1);
      }
    }
  }

  // 轨迹点
  for (const group of groups) {
    group.points.forEach((p, idx) => {
      if (p.x == null) return;
      const px = X(p.x), py = Y(p.y);
      const gids = p.gatewayIds ?? [];
      if (gids.length <= 1) {
        const color = gids[0] ? gatewayColor(gids[0]) : "#1f2937";
        ctx.beginPath(); ctx.arc(px, py, 5, 0, Math.PI * 2);
        ctx.fillStyle = color; ctx.fill();
        ctx.lineWidth = 1.6; ctx.strokeStyle = "#fff"; ctx.stroke();
      } else {
        ctx.beginPath(); ctx.arc(px, py, 6.5, 0, Math.PI * 2);
        ctx.fillStyle = "#ffffff"; ctx.fill();
        ctx.lineWidth = 2; ctx.strokeStyle = "#172033"; ctx.stroke();
        gids.forEach((gid, i) => {
          const ang = -Math.PI / 2 + (i * 2 * Math.PI) / gids.length;
          const dx = Math.cos(ang) * 11, dy = Math.sin(ang) * 11;
          ctx.beginPath(); ctx.arc(px + dx, py + dy, 2.8, 0, Math.PI * 2);
          ctx.fillStyle = gatewayColor(gid); ctx.fill();
          ctx.lineWidth = 1; ctx.strokeStyle = "#fff"; ctx.stroke();
        });
      }
      mapHit.push({ kind: "point", point: p, x: px, y: py, r: 11 });
      if (idx === 0) {
        ctx.font = "700 11px sans-serif"; ctx.textAlign = "left";
        ctx.fillStyle = "#15803d"; ctx.fillText(`起 ${clockMs(p.observedAt)}`, px + 9, py - 8);
      }
      if (idx === group.points.length - 1) {
        ctx.font = "700 11px sans-serif"; ctx.textAlign = "left";
        ctx.fillStyle = "#172033"; ctx.fillText(`终 ${clockMs(p.observedAt)}`, px + 9, py + 16);
      }
    });
  }

  // 底部说明
  const foot = $("#mapFoot");
  const naive = v?.naiveBaseline?.[0];
  const rev = (v?.coordinateRevisits ?? []).length;
  foot.innerHTML = `选中 <b>${esc(v?.plate ?? deviceId ?? "-")}</b>：规范点 ${v?.coverage?.pointCount ?? 0}，双网关共见 ${v?.coverage?.dualCount ?? 0} 点，
    缺失序号 [${(v?.coverage?.missingSequences ?? []).join(",") || "无"}]，缺口 ${v?.coverage?.gapCount ?? 0} 段；
    若只认负责网关 ${esc(naive?.responsibleGatewayId ?? "-")} 会丢失 ${naive?.lostCount ?? 0} 点；坐标往返保留 ${rev} 处。悬停点位查看链路溯源。`;
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

// 地图悬停
function bindMapHover() {
  const canvas = $("#map");
  const tip = $("#mapTip");
  canvas.addEventListener("mousemove", (ev) => {
    const rect = canvas.getBoundingClientRect();
    const mx = ev.clientX - rect.left, my = ev.clientY - rect.top;
    let hit = null;
    for (let i = mapHit.length - 1; i >= 0; i--) {
      const t = mapHit[i];
      if (Math.hypot(t.x - mx, t.y - my) <= (t.r ?? 10)) { hit = t; break; }
    }
    if (!hit) {
      // 区域多边形命中（世界坐标反算）
      if (mapView) {
        const wx = (mx - mapView.ox) / mapView.scale;
        const wy = (my - mapView.oy) / mapView.scale;
        for (const z of S.zones ?? []) {
          if (pointInPolygonLocal({ x: wx, y: wy }, z.polygon ?? [])) { hit = { kind: "zone", zone: z, x: mx, y: my }; break; }
        }
      }
    }
    if (!hit) { tip.hidden = true; return; }
    let html = "";
    if (hit.kind === "point") {
      const p = hit.point;
      const copies = (p.copies ?? []).map((c) =>
        `<div>· ${esc(c.gatewayId ?? c.forwardedBy ?? "?")} ← event ${esc(c.eventId)} ${c.batchId ? `[缓存批次 ${esc(c.batchId)}]` : ""} 收于 ${clockMs(c.receivedAt)}</div>`).join("");
      html = `<b>轨迹序号 ${p.sequence}</b> <span class="muted">${p.messageId ?? ""}</span><br/>
        设备时间 ${clockMs(p.observedAt)} UTC · 坐标 (${p.x}, ${p.y})<br/>
        观测网关：${(p.gatewayIds ?? []).map((g) => `<span style="color:${gatewayColor(g)}">●</span> ${esc(g)}`).join(" ")}<br/>
        <div style="margin-top:4px">${copies}</div>
        ${p.conflicts?.length ? `<div style="color:#fca5a5">冲突：${esc(p.conflicts.join("；"))}</div>` : ""}`;
    } else if (hit.kind === "zone") {
      const z = hit.zone;
      html = `<b>${esc(z.name)}</b>（${esc(z.kind)}）<br/>${z.kind === "restricted" ? "禁行区；是否告警取决于终端当时实际生效的配置版本。" : "作业允许区域，授权有独立有效期。"}`;
    } else if (hit.kind === "gap") {
      const g = hit.gap;
      html = `<b>覆盖缺口 ${g.type}</b><br/>序号 ${g.fromSequence}→${g.toSequence}${g.missingCount ? `，缺 ${g.missingCount} 包` : ""}<br/>时长 ${durationLabel(g.durationMs)}`;
    }
    tip.innerHTML = html;
    tip.hidden = false;
    const wrapRect = canvas.parentElement.getBoundingClientRect();
    const tx = Math.min(mx + 14, wrapRect.width - 320);
    const ty = Math.min(my + 14, wrapRect.height - tip.offsetHeight - 10);
    tip.style.left = `${Math.max(4, tx)}px`;
    tip.style.top = `${Math.max(4, ty)}px`;
  });
  canvas.addEventListener("mouseleave", () => { tip.hidden = true; });
}

// ---------------------------------------------------------------- 时间线 SVG

function renderTimeline() {
  const wrap = $("#timeline");
  const deviceId = selectedDevice;
  const evs = [];
  for (const r of S.configReleases ?? []) {
    if ((r.targets ?? []).includes(deviceId) || !r.targets?.length) {
      evs.push({ t: r.issuedAtMs, color: "#b45309", label: `发布 ${r.version}`, kind: "release" });
    }
  }
  for (const [did, tl] of Object.entries(S.configTimeline ?? {})) {
    if (did !== deviceId) continue;
    for (const e of tl) evs.push({ t: e.appliedAt, color: "#0d9488", label: `生效 ${e.version}`, kind: "config" });
  }
  for (const a of S.alarms ?? []) {
    if (a.deviceId !== deviceId) continue;
    evs.push({ t: a.startAt, color: a.status === "acknowledged" ? "#15803d" : "#b91c1c", label: `告警 ${a.zoneName}·${a.basisVersion}`, kind: "alarm", title: a.id });
    if (a.acknowledgedAt) evs.push({ t: a.acknowledgedAt, color: "#15803d", label: "告警确认", kind: "ok" });
  }
  const hos = (S.handovers ?? []).filter((h) => h.deviceId === deviceId);
  for (const h of hos) {
    evs.push({ t: h.requestedAt, color: "#2563eb", label: `接管发起 ${h.fromGatewayId}→${h.toGatewayId}`, kind: "ho" });
    for (const t of h.timeline) evs.push({ t: t.at, color: "#2563eb", label: t.type, kind: "ho", title: t.detail ?? "" });
    if (h.commit) evs.push({ t: h.commit.at, color: h.commit.reason === "operator-manual" ? "#7c3aed" : "#15803d", label: `提交 ${h.commit.reason}`, kind: "ho" });
    if (h.withdrawnAt) evs.push({ t: h.withdrawnAt, color: "#6b7588", label: "撤回", kind: "ho" });
  }
  evs.sort((a, b) => a.t - b.t);
  if (!evs.length) { wrap.innerHTML = '<p class="muted">暂无时间线事件。</p>'; return; }

  const t0 = evs[0].t - 120_000;
  const t1 = evs[evs.length - 1].t + 120_000;
  const W = 940, H = 190, L = 56, R = 20, axisY = 108;
  const X = (t) => L + ((t - t0) / Math.max(1, t1 - t0)) * (W - L - R);

  let svg = `<svg class="timeline-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="交接与配置时间线">`;
  // 交接阶段条
  for (const h of hos) {
    const end = h.commit?.at ?? h.withdrawnAt ?? h.requestedAt + 300_000;
    svg += `<rect x="${X(h.requestedAt)}" y="${axisY - 16}" width="${Math.max(2, X(end) - X(h.requestedAt))}" height="7" rx="3.5" fill="rgba(37,99,235,.16)" stroke="#2563eb" stroke-width="1"/>`;
    if (h.probe.satisfiedAt) svg += `<rect x="${X(h.requestedAt)}" y="${axisY - 26}" width="${Math.max(2, X(h.probe.satisfiedAt) - X(h.requestedAt))}" height="5" rx="2.5" fill="rgba(13,148,136,.55)"/>`;
  }
  // 时间轴
  svg += `<line x1="${L}" y1="${axisY}" x2="${W - R}" y2="${axisY}" stroke="#cbd3e1" stroke-width="1.5"/>`;
  const ticks = 6;
  for (let i = 0; i <= ticks; i++) {
    const t = t0 + ((t1 - t0) * i) / ticks;
    const x = X(t);
    svg += `<line x1="${x}" y1="${axisY - 4}" x2="${x}" y2="${axisY + 4}" stroke="#cbd3e1"/>`;
    svg += `<text class="tl-axis" x="${x}" y="${axisY + 18}" text-anchor="middle">${clockMs(t)}</text>`;
  }
  // 事件标记与标签（上下交错）
  evs.forEach((e, i) => {
    const x = X(e.t);
    const up = i % 2 === 0;
    const ly = up ? axisY - 34 : axisY + 40;
    svg += `<g class="tl-marker"><title>${esc(clockMs(e.t))} ${esc(e.label)}${e.title ? ` — ${esc(e.title)}` : ""}</title>`;
    svg += `<line x1="${x}" y1="${axisY}" x2="${x}" y2="${up ? axisY - 10 : axisY + 10}" stroke="${e.color}" stroke-width="1" opacity=".5"/>`;
    svg += `<circle cx="${x}" cy="${axisY}" r="5" fill="${e.color}" stroke="#fff" stroke-width="1.6"/>`;
    svg += `<text class="tl-label" x="${x}" y="${ly}" text-anchor="middle">${esc(e.label.length > 16 ? e.label.slice(0, 15) + "…" : e.label)}</text>`;
    svg += `</g>`;
  });
  svg += `</svg>`;
  wrap.innerHTML = svg;
}

// ---------------------------------------------------------------- 验证弹窗

async function openVerify() {
  const path = $("#packSelect").value;
  const modal = $("#verifyModal");
  $("#verifyBody").innerHTML = '<p class="muted">正在无头完整回放并执行场景期望…</p>';
  modal.hidden = false;
  try {
    const data = await api("/api/verify", { method: "POST", body: { path } });
    const r = data.report;
    const rows = r.results.map((x) => `<tr>
      <td>${x.pass ? '<span class="pass-text">PASS</span>' : '<span class="fail-text">FAIL</span>'}</td>
      <td><b>${esc(x.id)}</b><br/><span class="muted">${esc(x.desc)}</span></td>
      <td>${x.pass ? "" : `<div class="fail-detail">expected ${esc(JSON.stringify(x.expected))}<br/>actual ${esc(JSON.stringify(x.actual))}${x.detail ? `<br/>${esc(JSON.stringify(x.detail))}` : ""}</div>`}</td>
    </tr>`).join("");
    const verdicts = (data.snapshot?.vehicles ?? []).map((v) =>
      `<tr><td>${esc(v.plate)}</td><td>${verdictBadge(v)}</td><td>${esc(v.verdict?.decision ?? "-")}</td><td class="muted">${(v.verdict?.reasons ?? []).map((r2) => esc(r2.code)).join(", ") || "—"}</td></tr>`).join("");
    $("#verifyBody").innerHTML = `
      <div class="verify-summary">
        <span class="badge ${r.ok ? "badge-ok" : "badge-hold"}" style="font-size:14px;padding:6px 14px">${r.ok ? "✅ 全部期望通过" : "❌ 存在失败断言"}</span>
        <span class="badge badge-info">${r.passed}/${r.total} 断言</span>
        <span class="badge badge-gray">摄入错误 ${r.ingestErrors?.length ?? 0}</span>
        <span class="badge badge-gray">虚拟时钟 ${esc(r.serviceTimeLabel ?? "-")}</span>
      </div>
      <div class="verify-verdicts"><h3 style="margin-bottom:6px">车辆结论（场景 decisionAt）</h3>
        <table class="expect-table"><thead><tr><th>车辆</th><th>结论</th><th>码</th><th>阻断原因</th></tr></thead><tbody>${verdicts}</tbody></table></div>
      <table class="expect-table"><thead><tr><th style="width:70px">结果</th><th>期望</th><th>差异</th></tr></thead><tbody>${rows}</tbody></table>`;
  } catch (err) {
    $("#verifyBody").innerHTML = `<p class="fail-text">验证失败：${esc(err.message)}</p>`;
  }
}

// ---------------------------------------------------------------- 事件绑定

function bindEvents() {
  $("#btnLoad").addEventListener("click", async () => {
    try { await loadPack($("#packSelect").value, false); toast("场景已加载"); }
    catch (e) { toast(e.message, true); }
  });
  $("#btnPlay").addEventListener("click", async () => {
    if (!S?.packId) { await loadPack($("#packSelect").value, true); return; }
    await api("/api/replay/play", { method: "POST", body: { speedSimMs: Number($("#speedSelect").value) } });
    refresh();
  });
  $("#btnPause").addEventListener("click", async () => { await api("/api/replay/pause", { method: "POST" }); refresh(); });
  $("#btnStep").addEventListener("click", async () => {
    try { S = await api("/api/replay/step", { method: "POST" }); renderAll(); }
    catch (e) { toast(e.message, true); }
  });
  $("#btnReset").addEventListener("click", async () => {
    S = await api("/api/replay/reset", { method: "POST" });
    selectedDevice = S.vehicles[0]?.deviceId ?? selectedDevice;
    renderAll(); toast("已重置回放");
  });
  $("#speedSelect").addEventListener("change", async () => {
    if (S?.replay?.playing) await api("/api/replay/play", { method: "POST", body: { speedSimMs: Number($("#speedSelect").value) } });
  });
  $("#btnVerify").addEventListener("click", openVerify);
  $("#btnCloseVerify").addEventListener("click", () => { $("#verifyModal").hidden = true; });
  $("#verifyModal").addEventListener("click", (e) => { if (e.target.id === "verifyModal") $("#verifyModal").hidden = true; });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") $("#verifyModal").hidden = true; });

  $("#fleetBody").addEventListener("click", (e) => {
    const row = e.target.closest("tr[data-device]");
    if (!row) return;
    selectedDevice = row.dataset.device;
    renderAll();
  });

  // 操作面板按钮（事件委托）
  $("#actionPanel").addEventListener("click", async (e) => {
    const btn = e.target.closest("button[data-act]");
    if (!btn || btn.disabled) return;
    const act = btn.dataset.act;
    const deviceId = selectedDevice;
    try {
      if (act === "request-takeover") {
        const toGatewayId = $("#targetGwSelect").value;
        S = await api("/api/operator/action", { method: "POST", body: { action: "request_takeover", deviceId, toGatewayId, reason: "控制台手动发起" } });
        toast(`接管已发起：${deviceId} → ${toGatewayId}`);
      } else if (act === "withdraw") {
        const ho = S.handovers.find((h) => h.deviceId === deviceId && h.status === "active");
        S = await api("/api/operator/action", { method: "POST", body: { action: "withdraw", deviceId, handoverId: ho?.id, reason: "调度员控制台撤回" } });
        toast("接管已撤回，负责网关保持不变");
      } else if (act === "manual-confirm") {
        const ho = S.handovers.find((h) => h.deviceId === deviceId && h.status === "active");
        S = await api("/api/operator/action", { method: "POST", body: { action: "manual_confirm", deviceId, handoverId: ho?.id, note: "调度员人工确认（记录豁免）" } });
        toast("已人工确认接管");
      }
      renderAll();
    } catch (err) { toast(err.message, true); }
  });

  // 详情内告警确认
  $("#detailBody").addEventListener("click", async (e) => {
    const btn = e.target.closest('button[data-act="ack-alarm"]');
    if (!btn) return;
    try {
      S = await api("/api/operator/action", { method: "POST", body: { action: "ack_alarm", alarmId: btn.dataset.id, note: "控制台确认" } });
      renderAll(); toast("告警已确认，阻断事项已闭合");
    } catch (err) { toast(err.message, true); }
  });

  // 事项关闭 / 配置风险接受
  $("#itemsList").addEventListener("click", async (e) => {
    const btn = e.target.closest("button[data-act]");
    if (!btn) return;
    try {
      if (btn.dataset.act === "resolve-item") {
        S = await api("/api/operator/action", { method: "POST", body: { action: "resolve_item", itemId: btn.dataset.id, note: "调度员控制台确认关闭" } });
        toast("事项已关闭");
      } else if (btn.dataset.act === "waive-config") {
        S = await api("/api/operator/action", {
          method: "POST",
          body: { action: "waive_config", itemId: btn.dataset.id, deviceId: btn.dataset.device, configId: btn.dataset.config, version: btn.dataset.version, note: "调度员人工接受配置未生效期间的风险" },
        });
        toast("已记录人工风险接受，事项闭合");
      }
      renderAll();
    } catch (err) { toast(err.message, true); }
  });

  bindMapHover();
  window.addEventListener("resize", () => renderMap());
  new ResizeObserver(() => renderMap()).observe($("#map").parentElement);
}

// ---------------------------------------------------------------- 启动

(async function main() {
  bindEvents();
  try {
    await loadPacks();
    const alpha = packs.find((p) => p.scenarioId === "port-alpha-dual-gateway") ?? packs[0];
    if (alpha) {
      $("#packSelect").value = alpha.path;
      await loadPack(alpha.path, true); // 自动加载旗舰场景并播放
    } else {
      await refresh();
    }
  } catch (err) {
    console.error(err);
    await refresh();
  }
  setInterval(refresh, 1000);
})();
