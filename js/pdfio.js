// PDF lesen/schreiben mit pdf-lib.
// Skriptor schreibt seine Anmerkungen als eigene, markierte Inhaltsebene in jede Seite
// (sichtbar in jedem PDF-Programm) und legt zusätzlich die bearbeitbaren Daten als JSON
// im Dokumentkatalog ab. Beim erneuten Öffnen wird die Ebene entfernt und aus dem JSON neu aufgebaut.
import {
  PDFDocument, PDFName, PDFArray, PDFDict, PDFRawStream, PDFStream, PDFRef, PDFNumber,
  StandardFonts, degrees, decodePDFRawStream,
} from '../vendor/pdf-lib.esm.min.js';
import { inkOutline } from './ink.js';

const MARK = PDFName.of('SkriptorLayer');
const DATA_KEY = PDFName.of('SkriptorData');
const FONT_NAME = 'SkF1';
const GS_NAME = 'SkGS1';

export class PdfFile {
  constructor(doc) {
    this.doc = doc;
    this.font = null;
  }

  static async open(bytes) {
    const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
    if (doc.isEncrypted) throw new Error('Die PDF ist verschlüsselt und kann nicht bearbeitet werden.');
    const f = new PdfFile(doc);
    const data = f.readData();
    const stripped = f.stripLayers();
    // Bytes für die Anzeige: ohne eigene Ebene, sonst würde doppelt gezeichnet.
    const displayBytes = stripped ? await doc.save({ useObjectStreams: false }) : bytes;
    return { file: f, data, displayBytes };
  }

  readData() {
    try {
      const ref = this.doc.catalog.get(DATA_KEY);
      if (!ref) return null;
      const stream = this.doc.context.lookup(ref);
      if (!(stream instanceof PDFRawStream)) return null;
      const raw = decodePDFRawStream(stream).decode();
      return JSON.parse(new TextDecoder().decode(raw));
    } catch (e) {
      console.warn('Skriptor-Daten unlesbar', e);
      return null;
    }
  }

  // Entfernt alle von Skriptor geschriebenen Inhaltsströme. Gibt true zurück, wenn etwas entfernt wurde.
  stripLayers() {
    const ctx = this.doc.context;
    let changed = false;
    for (const page of this.doc.getPages()) {
      const contents = page.node.get(PDFName.of('Contents'));
      const arr = contents instanceof PDFRef ? ctx.lookup(contents) : contents;
      if (!(arr instanceof PDFArray)) continue;
      for (let i = arr.size() - 1; i >= 0; i--) {
        const item = arr.get(i);
        const s = item instanceof PDFRef ? ctx.lookup(item) : item;
        if (s instanceof PDFStream && s.dict.get(MARK)) {
          arr.remove(i);
          if (item instanceof PDFRef) ctx.delete(item);
          changed = true;
        }
      }
    }
    const dref = this.doc.catalog.get(DATA_KEY);
    if (dref) {
      this.doc.catalog.delete(DATA_KEY);
      if (dref instanceof PDFRef) ctx.delete(dref);
      changed = true;
    }
    return changed;
  }

  // state: { rotations: number[], annots: {[i]: [...]}, ocr: {[i]: {src, rot, words}} }
  async save(state) {
    const doc = this.doc;
    const ctx = doc.context;
    this.stripLayers();
    if (!this.font) this.font = await doc.embedFont(StandardFonts.Helvetica);
    const font = this.font;
    const pages = doc.getPages();
    const gs = ctx.obj({ Type: 'ExtGState', BM: 'Multiply', CA: 1, ca: 1 });

    pages.forEach((page, i) => {
      const rot = state.rotations[i];
      if (rot != null && ((page.getRotation().angle % 360) + 360) % 360 !== rot) page.setRotation(degrees(rot));
      const annots = state.annots[i] || [];
      const ocr = state.ocr[i];
      const ops = [];
      if (ocr && ocr.src === 'ocr' && ocr.words.length) ops.push(invisibleText(ocr, font));
      for (const a of annots) ops.push(annotOps(a, font));
      const body = ops.filter(Boolean).join('\n');
      if (!body) return;

      const { Resources, Contents } = page.node.normalizedEntries();
      const fonts = Resources.lookup(PDFName.of('Font'), PDFDict);
      fonts.set(PDFName.of(FONT_NAME), font.ref);
      const gss = Resources.lookup(PDFName.of('ExtGState'), PDFDict);
      gss.set(PDFName.of(GS_NAME), gs);

      const mk = (s) => ctx.register(ctx.flateStream(s, { SkriptorLayer: true }));
      Contents.insert(0, mk('q'));
      Contents.push(mk('Q'));
      Contents.push(mk('q\n' + body + '\nQ'));
    });

    const json = JSON.stringify({ v: 1, app: 'Skriptor', annots: state.annots, ocr: onlyOcr(state.ocr) });
    const dataRef = ctx.register(ctx.flateStream(new TextEncoder().encode(json), { SkriptorLayer: true }));
    doc.catalog.set(DATA_KEY, dataRef);
    return await doc.save({ useObjectStreams: false });
  }
}

function onlyOcr(ocr) {
  const out = {};
  for (const k in ocr) if (ocr[k] && ocr[k].src === 'ocr') out[k] = ocr[k];
  return out;
}

const n = (v) => (Math.round(v * 100) / 100).toString();

export function hexToRgb(hex) {
  const h = hex.replace('#', '');
  return [0, 2, 4].map((o) => parseInt(h.substr(o, 2), 16) / 255);
}
const rgb = (hex) => hexToRgb(hex).map(n).join(' ');

const encCache = new Map();
function safeHex(font, text) {
  let out = '';
  for (const ch of text) {
    let ok = encCache.get(ch);
    if (ok === undefined) {
      try { font.encodeText(ch); ok = true; } catch { ok = false; }
      encCache.set(ch, ok);
    }
    out += ok ? ch : (ch === '\t' ? ' ' : '?');
  }
  return { str: out, hex: font.encodeText(out).toString() };
}

function annotOps(a, font) {
  switch (a.t) {
    case 'hl': {
      const rs = a.rects.map(([x0, y0, x1, y1]) => `${n(x0)} ${n(y0)} ${n(x1 - x0)} ${n(y1 - y0)} re`).join(' ');
      return `q /${GS_NAME} gs ${rgb(a.color)} rg ${rs} f Q`;
    }
    case 'mk': {
      if (a.pts.length < 2) return '';
      const p = a.pts.map((pt, i) => `${n(pt[0])} ${n(pt[1])} ${i ? 'l' : 'm'}`).join(' ');
      return `q /${GS_NAME} gs ${rgb(a.color)} RG ${n(a.w)} w 1 J 1 j ${p} S Q`;
    }
    case 'ink': {
      const o = inkOutline(a);
      if (o.length < 3) return '';
      const p = o.map((pt, i) => `${n(pt[0])} ${n(pt[1])} ${i ? 'l' : 'm'}`).join(' ');
      return `q ${rgb(a.color)} rg ${p} h f Q`;
    }
    case 'tx': {
      const lines = a.text.split('\n');
      const th = (a.rot * Math.PI) / 180;
      const c = Math.cos(th), s = Math.sin(th);
      const lh = a.size * 1.25;
      let out = `q ${rgb(a.color)} rg BT 0 Tr 100 Tz /${FONT_NAME} ${n(a.size)} Tf`;
      lines.forEach((ln, i) => {
        const d = a.size * 0.97 + i * lh; // Abstand von oben bis zur Grundlinie
        const x = a.x + s * d, y = a.y - c * d;
        const { hex } = safeHex(font, ln);
        out += ` ${n(c)} ${n(s)} ${n(-s)} ${n(c)} ${n(x)} ${n(y)} Tm ${hex} Tj`;
      });
      return out + ' ET Q';
    }
  }
  return '';
}

// Unsichtbare Textebene aus der Texterkennung, damit auch andere Programme durchsuchen/kopieren können.
function invisibleText(ocr, font) {
  const r = ((ocr.rot || 0) % 360 + 360) % 360;
  const th = (r * Math.PI) / 180;
  const c = Math.cos(th), s = Math.sin(th);
  let out = `q BT 3 Tr`;
  for (const w of ocr.words) {
    const [x0, y0, x1, y1, , text] = w;
    if (!text) continue;
    const horiz = r === 0 || r === 180;
    const len = horiz ? x1 - x0 : y1 - y0;
    const h = horiz ? y1 - y0 : x1 - x0;
    if (len <= 0 || h <= 0) continue;
    const size = Math.max(1, h * 0.9);
    const { str, hex } = safeHex(font, text);
    const nat = font.widthOfTextAtSize(str, size) || 1;
    const tz = (len / nat) * 100;
    const org = { 0: [x0, y0], 90: [x1, y0], 180: [x1, y1], 270: [x0, y1] }[r] || [x0, y0];
    const off = h * 0.2; // Grundlinie leicht über der Unterkante
    const ox = org[0] - s * off, oy = org[1] + c * off;
    out += ` /${FONT_NAME} ${n(size)} Tf ${n(tz)} Tz ${n(c)} ${n(s)} ${n(-s)} ${n(c)} ${n(ox)} ${n(oy)} Tm ${hex} Tj`;
  }
  return out + ' 0 Tr ET Q';
}
