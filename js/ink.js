// Geometrie-Helfer: Strich-Umrisse, Trefferprüfung, Radieren.
import { getStroke } from '../vendor/perfect-freehand.mjs';

const outlineCache = new WeakMap();

// Stifttypen wie bei GoodNotes: Füller (druckabhängig), Kugelschreiber (gleichmäßig), Pinsel (stark variierend, spitz auslaufend)
export const PEN_KINDS = { fountain: 'Füller', ball: 'Kugelschreiber', brush: 'Pinsel' };
export function inkOutline(a) {
  let o = outlineCache.get(a);
  if (o) return o;
  const kind = a.k || (a.pr ? 'fountain' : 'ball');
  const w = a.w;
  let opts;
  if (kind === 'ball') {
    opts = { size: w, thinning: 0, smoothing: 0.5, streamline: 0.25, simulatePressure: false };
  } else if (kind === 'brush') {
    opts = { size: w * 3, thinning: a.pr ? 0.8 : 0.55, smoothing: 0.7, streamline: 0.35, simulatePressure: !a.pr,
      start: { taper: w * 8, cap: true }, end: { taper: w * 12, cap: true } };
  } else {
    opts = { size: w * 1.6, thinning: a.pr ? 0.6 : 0.45, smoothing: 0.55, streamline: 0.28, simulatePressure: !a.pr && !!a.k };
  }
  o = getStroke(a.pts, { start: { cap: true }, end: { cap: true }, ...opts, last: true });
  outlineCache.set(a, o);
  return o;
}

export function distToSeg(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const l2 = dx * dx + dy * dy;
  let t = l2 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0;
  t = Math.max(0, Math.min(1, t));
  const x = ax + t * dx, y = ay + t * dy;
  return Math.hypot(px - x, py - y);
}

// Markierungsfläche: [x0,y0,x1,y1] oder Viereck [x,y × 4] (schiefe Zeile)
export function rectBox(r) {
  if (r.length !== 8) return r;
  const xs = [r[0], r[2], r[4], r[6]], ys = [r[1], r[3], r[5], r[7]];
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}
export function bbox(a) {
  if (a.t === 'hl') {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const q of a.rects) { const r = rectBox(q); x0 = Math.min(x0, r[0]); y0 = Math.min(y0, r[1]); x1 = Math.max(x1, r[2]); y1 = Math.max(y1, r[3]); }
    return [x0, y0, x1, y1];
  }
  if (a.t === 'ink' || a.t === 'mk') {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const p of a.pts) { x0 = Math.min(x0, p[0]); y0 = Math.min(y0, p[1]); x1 = Math.max(x1, p[0]); y1 = Math.max(y1, p[1]); }
    const m = a.w / 2;
    return [x0 - m, y0 - m, x1 + m, y1 + m];
  }
  if (a.t === 'tx') return a._bbox || [a.x, a.y - a.size, a.x + a.size * 4, a.y];
  return [0, 0, 0, 0];
}

export function hit(a, x, y, r) {
  if (a.t === 'hl') return a.rects.some((q0) => { const q = rectBox(q0); return x >= q[0] - r && x <= q[2] + r && y >= q[1] - r && y <= q[3] + r; });
  if (a.t === 'ink' || a.t === 'mk') {
    const lim = r + a.w / 2;
    const p = a.pts;
    if (p.length === 1) return Math.hypot(x - p[0][0], y - p[0][1]) <= lim;
    for (let i = 1; i < p.length; i++) if (distToSeg(x, y, p[i - 1][0], p[i - 1][1], p[i][0], p[i][1]) <= lim) return true;
    return false;
  }
  if (a.t === 'tx') {
    const b = bbox(a);
    return x >= b[0] - r && x <= b[2] + r && y >= b[1] - r && y <= b[3] + r;
  }
  return false;
}

// Präziser Radierer: entfernt nur die Teile innerhalb des Radius. Gibt null zurück, wenn nichts getroffen,
// sonst ein Array von Ersatzobjekten (kann leer sein).
export function erasePartial(a, x, y, r) {
  if (!hit(a, x, y, r)) return null;
  if (a.t === 'ink' || a.t === 'mk') {
    const pts = densify(a.pts, Math.max(r / 3, 0.5));
    const lim = r + (a.t === 'mk' ? a.w / 2 : a.w / 4);
    const pieces = [];
    let cur = [];
    for (const p of pts) {
      if (Math.hypot(p[0] - x, p[1] - y) <= lim) {
        if (cur.length > 1) pieces.push(cur);
        cur = [];
      } else cur.push(p);
    }
    if (cur.length > 1) pieces.push(cur);
    return pieces.map((pp) => ({ ...a, id: uid(), pts: pp }));
  }
  if (a.t === 'hl') {
    const rects = [];
    for (const q of a.rects) {
      if (q.length === 8) {
        // Viereck p0→p1 (oben), p3→p2 (unten): entlang der Zeile ausschneiden
        const [ax, ay, bx, by, cx, cy, dx, dy] = q;
        const ux = bx - ax, uy = by - ay, L = Math.hypot(ux, uy) || 1;
        const bb = rectBox(q);
        if (!(x >= bb[0] - r && x <= bb[2] + r && y >= bb[1] - r && y <= bb[3] + r)) { rects.push(q); continue; }
        const t = ((x - ax) * ux + (y - ay) * uy) / (L * L), dt = r / L;
        const at = (t1) => [ax + ux * t1, ay + uy * t1, dx + (cx - dx) * t1, dy + (cy - dy) * t1];
        const t0 = t - dt, t1 = t + dt;
        if (t0 > 0.01) { const e = at(Math.min(1, t0)); rects.push([ax, ay, e[0], e[1], e[2], e[3], dx, dy]); }
        if (t1 < 0.99) { const st = at(Math.max(0, t1)); rects.push([st[0], st[1], bx, by, cx, cy, st[2], st[3]]); }
        continue;
      }
      const [x0, y0, x1, y1] = q;
      const touched = x >= x0 - r && x <= x1 + r && y >= y0 - r && y <= y1 + r;
      if (!touched) { rects.push(q); continue; }
      if (x1 - x0 >= y1 - y0) {
        if (x - r > x0 + 0.5) rects.push([x0, y0, x - r, y1]);
        if (x + r < x1 - 0.5) rects.push([x + r, y0, x1, y1]);
      } else {
        if (y - r > y0 + 0.5) rects.push([x0, y0, x1, y - r]);
        if (y + r < y1 - 0.5) rects.push([x0, y + r, x1, y1]);
      }
    }
    return rects.length ? [{ ...a, id: uid(), rects }] : [];
  }
  return null;
}

function densify(pts, step) {
  const out = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    const d = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const k = Math.floor(d / step);
    for (let j = 1; j < k; j++) {
      const t = j / k;
      const p = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
      if (a.length > 2) p.push(a[2] + (b[2] - a[2]) * t);
      out.push(p);
    }
    out.push(b);
  }
  return out;
}

export function translate(a, dx, dy) {
  if (a.t === 'hl') return { ...a, rects: a.rects.map((q) => q.map((v, j) => v + (j % 2 ? dy : dx))) };
  if (a.t === 'ink' || a.t === 'mk') return { ...a, pts: a.pts.map((p) => { const q = p.slice(); q[0] += dx; q[1] += dy; return q; }) };
  if (a.t === 'tx') return { ...a, x: a.x + dx, y: a.y + dy, _bbox: undefined };
  return a;
}

// Gerade Linie mit gleichmäßig verteilten Punkten (perfect-freehand braucht mehrere Punkte).
export function straightLine(p0, p1, pressure) {
  const d = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
  const k = Math.max(2, Math.ceil(d / 2));
  const out = [];
  for (let i = 0; i <= k; i++) {
    const t = i / k;
    out.push([p0[0] + (p1[0] - p0[0]) * t, p0[1] + (p1[1] - p0[1]) * t, pressure]);
  }
  return out;
}

let counter = 0;
export function uid() {
  return Date.now().toString(36) + (counter++).toString(36) + Math.random().toString(36).slice(2, 6);
}
