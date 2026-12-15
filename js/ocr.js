// Texterkennung (offline) mit tesseract.js, eine Seite nach der anderen im Hintergrund.
import Tesseract from '../vendor/tess/tesseract.esm.min.js';
const { createWorker } = Tesseract;
import { wordBand, isNoise } from './layout.js';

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
  const rects = opts.rects && opts.rects.length ? opts.rects : [null];
  const words = [];
  let line = 0, score = 0;
  for (const rect of rects) {
    const { data } = await worker.recognize(canvas, rect ? { rectangle: rect } : {}, { blocks: true, text: false });
    for (const b of data.blocks || []) {
      for (const p of b.paragraphs || []) {
        for (const l of p.lines || []) {
          let any = false;
          for (const w of l.words || []) {
            const t = (w.text || '').trim();
            if (!t || w.confidence < 25) continue;
            if (w.confidence >= 70 && /\p{L}{3,}/u.test(t)) score++;
            const bb = w.bbox;
            if (opts.img && isNoise(opts.img, bb, opts.gutters)) continue;
            const a = toPdf(bb.x0, bb.y0);
            const c = toPdf(bb.x1, bb.y1);
            const entry = [
              Math.min(a[0], c[0]), Math.min(a[1], c[1]), Math.max(a[0], c[0]), Math.max(a[1], c[1]),
              line, t, null, null,
            ];
            // Zeichengrenzen (buchstabengenaues Markieren), kompakt als 2-stellige Prozentwerte
            const sy = w.symbols || [];
            const chars = [...t];
            const Wd = bb.x1 - bb.x0;
            if (chars.length > 1 && sy.length === chars.length && Wd > 0) {
              let s = '';
              for (let j = 0; j < sy.length - 1; j++) {
                const m = (sy[j].bbox.x1 + sy[j + 1].bbox.x0) / 2;
                s += String(Math.max(0, Math.min(99, Math.round(((m - bb.x0) / Wd) * 100)))).padStart(2, '0');
              }
              entry[6] = s;
            }
            // Grundlinie & Mittellänge aus den Pixeln: "BBXX" (Anteile der Wortbox-Höhe, von oben)
            if (opts.img) {
              const band = wordBand(opts.img, bb);
              if (band) entry[7] = String(Math.min(99, Math.round(band.bf * 99))).padStart(2, '0') + String(Math.min(99, Math.round(band.xf * 99))).padStart(2, '0');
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
