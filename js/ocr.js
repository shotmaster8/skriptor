// Texterkennung (offline) mit tesseract.js, eine Seite nach der anderen im Hintergrund.
import Tesseract from '../vendor/tess/tesseract.esm.min.js';
const { createWorker } = Tesseract;

const base = new URL('../', import.meta.url);
let workerPromise = null;

function getWorker() {
  if (!workerPromise) {
    workerPromise = createWorker(['deu', 'eng'], 1, {
      workerPath: new URL('vendor/tess/worker.min.js', base).href,
      corePath: new URL('vendor/tess/core', base).href,
      langPath: new URL('vendor/tess/lang', base).href,
      gzip: true,
      cacheMethod: 'none',
      workerBlobURL: false,
    }).catch((e) => { workerPromise = null; throw e; });
  }
  return workerPromise;
}

// canvas: gerenderte Seite; toPdf(x,y) wandelt Bildpixel in PDF-Koordinaten.
// Ergebnis: Wörter als [x0,y0,x1,y1,zeile,text] in PDF-Koordinaten, in Lesereihenfolge.
export async function recognize(canvas, toPdf) {
  const worker = await getWorker();
  const { data } = await worker.recognize(canvas, {}, { blocks: true, text: false });
  const words = [];
  let line = 0;
  for (const b of data.blocks || []) {
    for (const p of b.paragraphs || []) {
      for (const l of p.lines || []) {
        let any = false;
        for (const w of l.words || []) {
          const t = (w.text || '').trim();
          if (!t || w.confidence < 25) continue;
          const a = toPdf(w.bbox.x0, w.bbox.y0);
          const c = toPdf(w.bbox.x1, w.bbox.y1);
          const entry = [
            Math.min(a[0], c[0]), Math.min(a[1], c[1]), Math.max(a[0], c[0]), Math.max(a[1], c[1]),
            line, t,
          ];
          // Zeichengrenzen (für buchstabengenaues Markieren), kompakt als 2-stellige Prozentwerte
          const sy = w.symbols || [];
          const chars = [...t];
          const W = w.bbox.x1 - w.bbox.x0;
          if (chars.length > 1 && sy.length === chars.length && W > 0) {
            let s = '';
            for (let j = 0; j < sy.length - 1; j++) {
              const b = (sy[j].bbox.x1 + sy[j + 1].bbox.x0) / 2;
              s += String(Math.max(0, Math.min(99, Math.round(((b - w.bbox.x0) / W) * 100)))).padStart(2, '0');
            }
            entry.push(s);
          }
          words.push(entry);
          any = true;
        }
        if (any) line++;
      }
    }
  }
  return words;
}

export async function terminate() {
  if (workerPromise) {
    const w = await workerPromise.catch(() => null);
    workerPromise = null;
    if (w) await w.terminate();
  }
}
