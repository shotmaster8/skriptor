// Texterkennung (offline) mit tesseract.js, eine Seite nach der anderen im Hintergrund.
import Tesseract from '../vendor/tess/tesseract.esm.min.js';
const { createWorker } = Tesseract;
import { wordBand, isNoise, superscriptRight, trimNoise, extendEdges } from './layout.js';

const base = new URL('../', import.meta.url);
// Mehrere Erkennungs-Worker parallel (je nach Prozessorkernen), damit lange Skripte schneller fertig sind
export const POOL_SIZE = Math.max(1, Math.min(3, Math.floor((navigator.hardwareConcurrency || 2) / 2)));
const pool = [];
const waiting = [];
function newWorker() {
  return createWorker(['deu', 'eng'], 1, {
    workerPath: new URL('vendor/tess/worker.min.js', base).href,
    corePath: new URL('vendor/tess/core', base).href,
    langPath: new URL('vendor/tess/lang', base).href,
    gzip: true,
    cacheMethod: 'none',
    workerBlobURL: false,
  });
}
async function acquire() {
  for (const p of pool) if (!p.busy) { p.busy = true; return p; }
  if (pool.length < POOL_SIZE) {
    const p = { busy: true, w: newWorker() };
    p.w.catch(() => { const k = pool.indexOf(p); if (k >= 0) pool.splice(k, 1); });
    pool.push(p);
    return p;
  }
  return new Promise((res) => waiting.push(res));
}
function release(p) {
  p.busy = false;
  const next = waiting.shift();
  if (next) { p.busy = true; next(p); }
}

// canvas: gerenderte Seite; toPdf(x,y) wandelt Bildpixel in PDF-Koordinaten.
// opts.rects: Bildbereiche, die getrennt erkannt werden (z. B. linke/rechte Buchseite)
// opts.img: Pixelanalyse (layout.grayOf) für Grundlinie/x-Höhe je Wort
// Ergebnis: Wörter als [x0,y0,x1,y1,zeile,text,zeichengrenzen|null,band|null] in PDF-Koordinaten, in Lesereihenfolge.
export async function recognize(canvas, toPdf, opts = {}) {
  const slot = await acquire();
  try { return await recognizeWith(await slot.w, canvas, toPdf, opts); } finally { release(slot); }
}
async function recognizeWith(worker, canvas, toPdf, opts) {
  // Teile: Rechtecke im Bild oder eigene (zugeschnittene) Bilder mit Versatz dx
  const parts = opts.parts && opts.parts.length ? opts.parts : (opts.rects && opts.rects.length ? opts.rects : [null]).map((r) => ({ rect: r }));
  const words = [];
  let line = 0, score = 0;
  const shift = (q, dx) => (dx ? { ...q, x0: q.x0 + dx, x1: q.x1 + dx } : q);
  for (const part of parts) {
    const dx = part.dx || 0;
    const { data } = await worker.recognize(part.canvas || canvas, part.rect ? { rectangle: part.rect } : {}, { blocks: true, text: false });
    for (const b of data.blocks || []) {
      for (const p of b.paragraphs || []) {
        for (const l of p.lines || []) {
          let any = false, prevX1 = -1;
          for (const w of l.words || []) {
            let t = (w.text || '').trim();
            if (!t) continue;
            if (w.confidence < 25) {
              // Unsichere Wörter behalten, wenn sie klar ein Wort enthalten (oft stört nur eine Hochzahl wie „⁴⁷“ die Erkennung)
              const clean = t.replace(/[^\p{L}\p{N}]+$/u, '');
              if (!/\p{L}{4,}/u.test(clean)) continue;
              t = clean;
            }
            if (w.confidence >= 70 && /\p{L}{3,}/u.test(t)) score++;
            let bb = shift(w.bbox, dx);
            let sy = (w.symbols || []).map((q) => (dx ? { ...q, bbox: shift(q.bbox, dx) } : q));
            const wb0 = bb;
            if (opts.img) {
              const tb = trimNoise(opts.img, bb);
              if (tb !== bb) {
                // Zeichen, die ganz im abgeschnittenen Raster liegen, verwerfen
                if (sy.length === [...t].length) {
                  const chars0 = [...t];
                  const keep = sy.map((q, j) => /[\p{L}\p{N}]/u.test(chars0[j]) || (q.bbox.x1 > tb.x0 && q.bbox.x0 < tb.x1));
                  const chars = [...t].filter((_, j) => keep[j]);
                  if (!chars.length) continue;
                  t = chars.join(''); sy = sy.filter((_, j) => keep[j]);
                } else sy = [];
                bb = tb;
                if (!/[\p{L}\p{N}]/u.test(t)) continue;
              }
            }
            if (opts.img && isNoise(opts.img, bb, opts.gutters)) continue;
            // Grundlinie & Mittellänge aus den Pixeln (absolut, vor einer evtl. Erweiterung)
            const band0 = opts.img ? wordBand(opts.img, bb) : null;
            const h0 = bb.y1 - bb.y0, base = band0 ? bb.y0 + band0.bf * h0 : null, xtop = band0 ? bb.y0 + band0.xf * h0 : null;
            if (band0 && base - xtop > 3) {
              // Wortkasten auf die eigene Zeile begrenzen (Erkennung nimmt manchmal Hochzahlen/Unterlängen der Nachbarzeile mit)
              const xh = base - xtop;
              bb = { x0: bb.x0, y0: Math.max(bb.y0, xtop - 1.15 * xh), x1: bb.x1, y1: Math.min(bb.y1, base + 0.8 * xh) };
              const nb = extendEdges(opts.img, bb, base, xtop, prevX1 + 1, bb.x1 + 3 * xh);
              if (nb !== bb) { bb = nb; if (nb.x0 < wb0.x0) sy = []; }
            }
            prevX1 = bb.x1;
            // Hochzahl (Fußnote) rechts am Wort mitnehmen
            const W0 = bb.x1 - bb.x0;
            const sup = opts.img ? superscriptRight(opts.img, bb) : null;
            if (sup) bb = sup;
            const a = toPdf(bb.x0, bb.y0);
            const c = toPdf(bb.x1, bb.y1);
            const entry = [
              Math.min(a[0], c[0]), Math.min(a[1], c[1]), Math.max(a[0], c[0]), Math.max(a[1], c[1]),
              line, t, null, null,
            ];
            // Zeichengrenzen (buchstabengenaues Markieren), kompakt als 2-stellige Prozentwerte
            const chars = [...t];
            const Wd = bb.x1 - bb.x0;
            if (chars.length > 1 && sy.length === chars.length && Wd > 0) {
              let s = '';
              for (let j = 0; j < sy.length - 1; j++) {
                const m = (sy[j].bbox.x1 + sy[j + 1].bbox.x0) / 2;
                s += String(Math.max(0, Math.min(99, Math.round(((m - bb.x0) / Wd) * 100)))).padStart(2, '0');
              }
              entry[6] = s;
            } else if (sup && chars.length > 1 && W0 > 0) {
              let s = '';
              for (let j = 1; j < chars.length; j++) s += String(Math.min(99, Math.round((j / chars.length) * (W0 / Wd) * 100))).padStart(2, '0');
              entry[6] = s;
            }
            if (band0) {
              const h = bb.y1 - bb.y0;
              const enc = (v) => String(Math.max(0, Math.min(99, Math.round(((v - bb.y0) / h) * 99)))).padStart(2, '0');
              entry[7] = enc(base) + enc(xtop);
            }
            words.push(entry);
            any = true;
          }
          if (any) line++;
        }
      }
    }
  }
  words.score = score; // Anzahl sicher erkannter Wörter (für die Ausrichtungsprüfung)
  return words;
}

export async function terminate() {
  for (const p of pool.splice(0)) { const w = await p.w.catch(() => null); if (w) await w.terminate(); }
}
