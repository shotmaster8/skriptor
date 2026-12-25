// Seitenanalyse direkt auf den Pixeln (vor und nach der Texterkennung):
// - findet die Buchmitte bzw. Spaltenlücken, damit jede Seite/Spalte getrennt erkannt wird
// - misst je Wort Grundlinie und Mittellänge (x-Höhe), damit Markierungen exakt auf der Zeile sitzen

// Graustufenbild + Schwellwert (Otsu) einer gerenderten Seite
export function grayOf(canvas) {
  const W = canvas.width, H = canvas.height;
  const data = canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H).data;
  const gray = new Uint8Array(W * H);
  const hist = new Uint32Array(256);
  for (let i = 0, j = 0; j < gray.length; i += 4, j++) {
    const v = (data[i] * 77 + data[i + 1] * 150 + data[i + 2] * 29) >> 8;
    gray[j] = v;
    hist[v]++;
  }
  // Otsu
  const total = gray.length;
  let sum = 0;
  for (let t = 0; t < 256; t++) sum += t * hist[t];
  let sumB = 0, wB = 0, best = 0, thr = 128;
  for (let t = 0; t < 256; t++) {
    wB += hist[t]; if (!wB) continue;
    const wF = total - wB; if (!wF) break;
    sumB += t * hist[t];
    const mB = sumB / wB, mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > best) { best = between; thr = t; }
  }
  // Papierhelligkeit (für die Erkennung von Rasterflächen)
  let acc = 0, bg = 255;
  for (let t = 255; t >= 0; t--) { acc += hist[t]; if (acc >= total * 0.3) { bg = t; break; } }
  return { gray, W, H, thr, bg };
}

// Senkrechte Lücken zwischen Seiten/Spalten. Gibt x-Bereiche [x0,x1] in Bildpixeln zurück.
// Text hat viele Hell-Dunkel-Wechsel je Pixelspalte; Bundschatten und Leerraum kaum.
export function findGutters(img) {
  const { gray, W, H, thr } = img;
  const step = Math.max(1, Math.round(W / 1200));
  const cols = Math.floor(W / step);
  const T = new Float32Array(cols);
  const y0 = Math.floor(H * 0.06), y1 = Math.floor(H * 0.94);
  for (let c = 0; c < cols; c++) {
    const x = c * step;
    let prev = gray[y0 * W + x] < thr, n = 0;
    for (let y = y0 + 1; y < y1; y++) {
      const ink = gray[y * W + x] < thr;
      if (ink !== prev) { n++; prev = ink; }
    }
    T[c] = n;
  }
  // glätten
  const r = Math.max(2, Math.round(cols * 0.004));
  const S = new Float32Array(cols);
  let acc = 0;
  for (let c = 0; c < cols + r; c++) {
    if (c < cols) acc += T[c];
    if (c - 2 * r - 1 >= 0) acc -= T[c - 2 * r - 1];
    const m = c - r;
    if (m >= 0 && m < cols) S[m] = acc / (Math.min(cols - 1, m + r) - Math.max(0, m - r) + 1);
  }
  const inner = Array.from(S.slice(Math.floor(cols * 0.08), Math.ceil(cols * 0.92))).filter((v) => v > 0).sort((a, b) => a - b);
  if (inner.length < 20) return [];
  const textLevel = inner[Math.floor(inner.length * 0.75)];
  if (textLevel < 8) return [];
  const low = textLevel * 0.12;
  const out = [];
  const from = Math.floor(cols * 0.22), to = Math.ceil(cols * 0.78);
  let start = -1;
  for (let c = from; c <= to; c++) {
    const isLow = c < to && S[c] <= low;
    if (isLow && start < 0) start = c;
    if (!isLow && start >= 0) {
      const wdt = c - start;
      if (wdt >= cols * 0.006) {
        // auf beiden Seiten muss richtiger Text stehen
        const side = Math.round(cols * 0.12);
        const mean = (a, b) => { let s = 0, n = 0; for (let q = Math.max(0, a); q < Math.min(cols, b); q++) { s += S[q]; n++; } return n ? s / n : 0; };
        if (mean(start - side, start) > textLevel * 0.35 && mean(c, c + side) > textLevel * 0.35) out.push([start * step, c * step]);
      }
      start = -1;
    }
  }
  // nur die breiteste Lücke je Bereich behalten (z. B. Bundschatten)
  return out;
}

// Ist die Box eher Rauschen (Bundschatten, Rasterflecken) als ein Wort?
// Echte Wörter haben 10–45 % dunkle Pixel; Schatten und Raster deutlich mehr.
export function isNoise(img, b, gutters) {
  const cx = (b.x0 + b.x1) / 2;
  for (const [g0, g1] of gutters || []) if (cx > g0 - 4 && cx < g1 + 4) return true;
  const band = wordBand(img, b);
  if (band && band.ratio > 0.72) return true;
  // Raster/Körnung: kaum echte Tinte, aber viel Grau und zerrissene Flecken
  const tx = texture(img, b.x0, b.y0, b.x1, b.y1);
  if (tx.mid > 0.55 && tx.ink < 0.2) return true;
  // Umgebung prüfen: Text hat über/unter sich hellen Zeilenabstand, Raster- und Schattenflächen nicht
  const h = b.y1 - b.y0;
  const r = inkRatio(img, b.x0, b.y0 - h, b.x1, b.y1 + h);
  return r > 0.34;
}
// Anteil echter Tinte und Anteil „grauer“ Pixel (Raster, Körnung) in einem Bereich
function texture(img, x0, y0, x1, y1) {
  const { gray, W, H, thr } = img;
  const bg = img.bg || 235, midHi = Math.max(thr + 5, bg - Math.max(8, 0.12 * (bg - thr)));
  x0 = Math.max(0, Math.floor(x0)); x1 = Math.min(W - 1, Math.ceil(x1));
  y0 = Math.max(0, Math.floor(y0)); y1 = Math.min(H - 1, Math.ceil(y1));
  let ink = 0, mid = 0, tot = 0;
  for (let y = y0; y <= y1; y++) { const row = y * W; for (let x = x0; x <= x1; x++) { const v = gray[row + x]; tot++; if (v < thr) ink++; else if (v < midHi) mid++; } }
  return tot ? { ink: ink / tot, mid: mid / tot } : { ink: 0, mid: 0 };
}
// Rasterstreifen, die die Erkennung an ein Wort angehängt hat, links/rechts abschneiden
export function trimNoise(img, b) {
  const h = b.y1 - b.y0, step = Math.max(2, Math.round(h * 0.15)), win = Math.max(4, Math.round(h * 0.35));
  const bad = (x) => { const t = texture(img, x, b.y0, x + win, b.y1); return t.mid > 0.45 && t.ink < 0.2; };
  let x0 = b.x0, x1 = b.x1;
  while (x1 - x0 > 2 * win && bad(x0)) x0 += step;
  while (x1 - x0 > 2 * win && bad(x1 - win)) x1 -= step;
  if (x0 === b.x0 && x1 === b.x1) return b;
  // auf die erste/letzte Tintenspalte setzen
  const { gray, W, thr } = img;
  const col = (x) => { let n = 0; for (let y = Math.max(0, Math.floor(b.y0)); y <= Math.min(img.H - 1, Math.ceil(b.y1)); y++) if (gray[y * W + x] < thr) n++; return n; };
  const need = Math.max(2, h * 0.08);
  if (x0 !== b.x0) { let x = Math.floor(x0); while (x < x1 && col(x) < need) x++; x0 = x; }
  if (x1 !== b.x1) { let x = Math.ceil(x1); while (x > x0 && col(x) < need) x--; x1 = x + 1; }
  return { x0, y0: b.y0, x1, y1: b.y1 };
}
function inkRatio(img, x0, y0, x1, y1) {
  const { gray, W, H, thr } = img;
  x0 = Math.max(0, Math.floor(x0)); x1 = Math.min(W - 1, Math.ceil(x1));
  y0 = Math.max(0, Math.floor(y0)); y1 = Math.min(H - 1, Math.ceil(y1));
  let n = 0, tot = 0;
  for (let y = y0; y <= y1; y += 1) { const row = y * W; for (let x = x0; x <= x1; x += 1) { tot++; if (gray[row + x] < thr) n++; } }
  return tot ? n / tot : 0;
}

// Grundlinie und Oberkante der Mittellänge eines Wortes (Bildkoordinaten, Box x0,y0,x1,y1).
// Rückgabe als Anteile der Wortbox-Höhe (0..1) oder null.
export function wordBand(img, b) {
  const { gray, W, H, thr } = img;
  const x0 = Math.max(0, Math.floor(b.x0)), x1 = Math.min(W - 1, Math.ceil(b.x1));
  const y0 = Math.max(0, Math.floor(b.y0)), y1 = Math.min(H - 1, Math.ceil(b.y1));
  const h = y1 - y0 + 1;
  if (h < 4 || x1 - x0 < 2) return null;
  const P = new Float32Array(h);
  let max = 0;
  const wd = x1 - x0 + 1;
  for (let y = y0; y <= y1; y++) {
    let n = 0, run = 0, best = 0;
    const row = y * W;
    for (let x = x0; x <= x1; x++) if (gray[row + x] < thr) { n++; if (++run > best) best = run; } else run = 0;
    // Unterstreichungen (Bleistift, Linien): lange durchgehende Tintenläufe gehören nicht zur Schrift
    if (best > 0.45 * wd && wd > 3 * h * 0.3) n = Math.max(0, n - best);
    P[y - y0] = n;
    if (n > max) max = n;
  }
  if (!max) return null;
  let ink = 0;
  for (let i = 0; i < h; i++) ink += P[i];
  const ratio = ink / (h * (x1 - x0 + 1));
  const lim = max * 0.45;
  let top = -1, bot = -1;
  for (let i = 0; i < h; i++) if (P[i] >= lim) { top = i; break; }
  for (let i = h - 1; i >= 0; i--) if (P[i] >= lim) { bot = i; break; }
  if (top < 0 || bot <= top) return null;
  return { xf: top / h, bf: (bot + 1) / h, ratio };
}

// Hochgestellte Zeichen (z. B. Fußnotenzahl) direkt rechts neben einem Wort finden.
// Gibt die erweiterte Box zurück oder null.
export function superscriptRight(img, b) {
  const { gray, W, H, thr } = img;
  const h = b.y1 - b.y0;
  if (h < 6) return null;
  const upTop = Math.max(0, Math.floor(b.y0 - 0.4 * h)), upBot = Math.floor(b.y0 + 0.5 * h);
  const loTop = Math.ceil(b.y0 + 0.62 * h), loBot = Math.min(H - 1, Math.floor(b.y1));
  const xEnd = Math.min(W - 1, Math.ceil(b.x1 + 1.1 * h));
  let last = -1, top = Infinity, gap = 0, started = false;
  for (let x = Math.ceil(b.x1) + 1; x <= xEnd; x++) {
    // Tinte muss im oberen Teil der Wortbox liegen (nicht nur darüber – das wären Unterlängen der Zeile darüber)
    let up = 0, lo = 0, t = Infinity;
    const inTop = Math.ceil(b.y0 + 0.04 * h);
    for (let y = inTop; y <= upBot; y++) if (gray[y * W + x] < thr) { up++; if (y < t) t = y; }
    if (up) { let y = t - 1; while (y >= upTop && gray[y * W + x] < thr) y--; t = y + 1; }
    for (let y = loTop; y <= loBot; y++) if (gray[y * W + x] < thr) lo++;
    if (lo > 0) break; // normales Zeichen (reicht bis zur Grundlinie) → keine Hochzahl
    if (up > 0) { started = true; last = x; gap = 0; top = Math.min(top, t); }
    else if (started) { if (++gap > 0.15 * h) break; }
    else if (x - b.x1 > 0.35 * h) return null; // zu weit weg
  }
  if (last < 0 || last - b.x1 < 0.08 * h) return null;
  return { x0: b.x0, y0: Math.min(b.y0, top), x1: last + 1, y1: b.y1 };
}

// Buchstaben, die die Erkennung am Wortrand verloren hat (z. B. neben Rasterflächen), wieder einschließen:
// direkt anschließende Tinte im Mittellängen-Band gehört noch zum Wort, bis eine Wortlücke kommt.
export function extendEdges(img, b, base, xtop, minX, maxX) {
  const { gray, W, thr } = img;
  const xh = base - xtop;
  if (!(xh > 3)) return b;
  const yA = Math.max(0, Math.floor(xtop + 0.15 * xh)), yB = Math.min(img.H - 1, Math.ceil(base - 0.15 * xh));
  const bg = img.bg || 235, midHi = Math.max(thr + 5, bg - Math.max(8, 0.12 * (bg - thr)));
  // 1 = Tinte, 0 = leer, -1 = Raster/Körnung (Grenze, nicht mehr Teil des Wortes)
  const inkCol = (x) => {
    let ink = 0, mid = 0, tr = 0, prev = false;
    for (let y = yA; y <= yB; y++) { const v = gray[y * W + x], d = v < thr; if (d) ink++; else if (v < midHi) mid++; if (y > yA && d !== prev) tr++; prev = d; }
    const n = yB - yA + 1;
    return mid > 0.5 * n || tr > Math.max(6, 0.3 * n) ? -1 : ink > 0 ? 1 : 0;
  };
  const maxGap = Math.max(2, Math.round(0.28 * xh)), maxExt = 1.6 * xh;
  const walk = (start, dir, limit) => {
    let last = null, gap = 0;
    for (let x = start; dir < 0 ? x >= limit : x <= limit; x += dir) {
      if (Math.abs(x - start) > maxExt) return null; // zu lang → eher etwas anderes
      const c = inkCol(x);
      if (c < 0) break;
      if (c) { last = x; gap = 0; } else if (++gap > maxGap) break;
    }
    return last;
  };
  let x0 = b.x0, x1 = b.x1;
  const l = walk(Math.floor(b.x0) - 1, -1, Math.max(0, Math.ceil(minX)));
  if (l !== null && b.x0 - l > 0.25 * xh) { const t = texture(img, l, yA, b.x0, yB); if (t.mid < 0.45 && t.ink > 0.12) x0 = l; }
  const r = walk(Math.ceil(b.x1) + 1, 1, Math.min(W - 1, Math.floor(maxX)));
  if (r !== null && r - b.x1 > 0.25 * xh) { const t = texture(img, b.x1, yA, r, yB); if (t.mid < 0.45 && t.ink > 0.12) x1 = r + 1; }
  return x0 === b.x0 && x1 === b.x1 ? b : { x0, y0: b.y0, x1, y1: b.y1 };
}
