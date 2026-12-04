// 通用时间、几何与集合工具。全部为纯函数，便于测试与回放确定性。

export function parseTime(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

export function toIso(ms) {
  if (ms === null || ms === undefined || Number.isNaN(ms)) return null;
  return new Date(ms).toISOString();
}

const pad = (n) => String(n).padStart(2, "0");

/** 紧凑本地风格时间标签（UTC，合成场景统一用 Z）。 */
export function fmtClock(ms) {
  if (ms === null || ms === undefined || Number.isNaN(ms)) return "--:--:--";
  const d = new Date(ms);
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

export function fmtDateTime(ms) {
  if (ms === null || ms === undefined || Number.isNaN(ms)) return "-";
  const d = new Date(ms);
  return `${d.getUTCMonth() + 1}-${pad(d.getUTCDate())} ${fmtClock(ms)} UTC`;
}

export function durationLabel(ms) {
  if (ms === null || ms === undefined || Number.isNaN(ms)) return "-";
  const s = Math.round(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h}h${pad(m)}m`;
  if (m > 0) return `${m}m${pad(sec)}s`;
  return `${sec}s`;
}

export function normalizePosition(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (Array.isArray(raw)) {
    if (raw.length < 2) return null;
    return { x: Number(raw[0]), y: Number(raw[1]) };
  }
  const x = raw.x ?? raw.lng ?? raw.longitude ?? raw[0];
  const y = raw.y ?? raw.lat ?? raw.latitude ?? raw[1];
  const nx = Number(x);
  const ny = Number(y);
  if (!Number.isFinite(nx) || !Number.isFinite(ny)) return null;
  return { x: nx, y: ny };
}

export function distance(a, b) {
  if (!a || !b) return null;
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/** 射线法点在多边形内；边界（含容差）视为在内。polygon 为 [{x,y}] 或 [[x,y]]。 */
export function pointInPolygon(point, polygon, epsilon = 1e-6) {
  const p = normalizePosition(point);
  const ring = (polygon ?? []).map((v) => normalizePosition(v)).filter(Boolean);
  if (!p || ring.length < 3) return false;
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i].x;
    const yi = ring[i].y;
    const xj = ring[j].x;
    const yj = ring[j].y;
    const intersect =
      yi > p.y !== yj > p.y &&
      p.x < ((xj - xi) * (p.y - yi)) / (yj - yi || Number.EPSILON) + xi;
    if (intersect) inside = !inside;
    // 边界判定
    const dx = xj - xi;
    const dy = yj - yi;
    const len2 = dx * dx + dy * dy;
    if (len2 > 0) {
      const t = Math.max(
        0,
        Math.min(1, ((p.x - xi) * dx + (p.y - yi) * dy) / len2),
      );
      const cx = xi + t * dx;
      const cy = yi + t * dy;
      if (Math.hypot(p.x - cx, p.y - cy) <= epsilon) return true;
    }
  }
  return inside;
}

export function polygonBounds(polygon) {
  const ring = (polygon ?? []).map((v) => normalizePosition(v)).filter(Boolean);
  if (!ring.length) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of ring) {
    minX = Math.min(minX, p.x);
    minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x);
    maxY = Math.max(maxY, p.y);
  }
  return { minX, minY, maxX, maxY, width: maxX - minX, height: maxY - minY };
}

export function boundsOfPoints(points) {
  const pts = (points ?? []).map(normalizePosition).filter(Boolean);
  if (!pts.length) return null;
  return polygonBounds(pts);
}

export function slug(value) {
  return String(value ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48) || "x";
}

export function deepClone(value) {
  return structuredClone(value);
}

export function groupBy(items, keyFn) {
  const out = new Map();
  for (const item of items) {
    const key = keyFn(item);
    if (!out.has(key)) out.set(key, []);
    out.get(key).push(item);
  }
  return out;
}
