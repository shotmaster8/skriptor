// PDF lesen/schreiben mit pdf-lib.
// Skriptor schreibt seine Anmerkungen als eigene, markierte Inhaltsebene in jede Seite
// (sichtbar in jedem PDF-Programm) und legt zusätzlich die bearbeitbaren Daten als JSON
// im Dokumentkatalog ab. Beim erneuten Öffnen wird die Ebene entfernt und aus dem JSON neu aufgebaut.
import {
  PDFDocument, PDFName, PDFArray, PDFDict, PDFRawStream, PDFStream, PDFRef,
  StandardFonts, degrees, decodePDFRawStream,
} from '../vendor/pdf-lib.esm.min.js';
import fontkit from '../vendor/fontkit.es.min.js';
import { inkOutline } from './ink.js';

const MARK = PDFName.of('SkriptorLayer');
const DATA_KEY = PDFName.of('SkriptorData');
const GS_NAME = 'SkGS1';
const base = new URL('../', import.meta.url);

// Schriften für Textfelder. Standardschriften brauchen keine Einbettung,
// die beiden anderen werden vollständig eingebettet (Teilmengen sind bei pdf-lib unzuverlässig).
export const FONTS = {
  sans: { label: 'Sans', css: 'Arial, "Liberation Sans", Helvetica, sans-serif', std: [StandardFonts.Helvetica, StandardFonts.HelveticaBold] },
  serif: { label: 'Serif', css: '"Times New Roman", "Liberation Serif", Tinos, Times, serif', std: [StandardFonts.TimesRoman, StandardFonts.TimesRomanBold] },
  mono: { label: 'Schreibmaschine', css: '"Courier New", "Liberation Mono", Cousine, Courier, monospace', std: [StandardFonts.Courier, StandardFonts.CourierBold] },
  hand: { label: 'Handschrift', css: '"Sk Caveat", cursive', file: ['Caveat_400Regular.ttf', 'Caveat_700Bold.ttf'] },
  round: { label: 'Rund', css: '"Sk Nunito", sans-serif', file: ['Nunito_400Regular.ttf', 'Nunito_700Bold.ttf'] },
};

const fileCache = new Map();
async function fontBytes(name) {
  if (!fileCache.has(name)) {
    fileCache.set(name, fetch(new URL('vendor/fonts/' + name, base)).then((r) => {
      if (!r.ok) throw new Error('Schrift fehlt: ' + name);
      return r.arrayBuffer();
    }));
  }
  return fileCache.get(name);
}

export class PdfFile {
  constructor(doc) {
    this.doc = doc;
    this.fonts = {};
    doc.registerFontkit(fontkit);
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

  // Neues Notizbuch mit einer Vorlagenseite
  static async createNotebook(template, size = [595.28, 841.89]) {
    const doc = await PDFDocument.create();
    doc.setTitle('Notizbuch');
    doc.setCreator('Skriptor');
    const page = doc.addPage(size);
    drawTemplate(doc, page, template);
    return await doc.save({ useObjectStreams: false });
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

  // Bytes für die Anzeige nach Änderungen an der Seitenstruktur
  async displayBytes() {
    this.stripLayers();
    return await this.doc.save({ useObjectStreams: false });
  }

  insertBlankPage(index, size, template) {
    const page = this.doc.insertPage(index, size);
    drawTemplate(this.doc, page, template);
  }

  removePage(index) {
    this.doc.removePage(index);
  }

  async font(key, bold) {
    const id = key + (bold ? 'B' : '');
    if (this.fonts[id]) return this.fonts[id];
    const def = FONTS[key] || FONTS.sans;
    let f;
    if (def.std) f = await this.doc.embedFont(def.std[bold ? 1 : 0]);
    else f = await this.doc.embedFont(await fontBytes(def.file[bold ? 1 : 0]), { subset: false, features: { calt: false, liga: false, clig: false, dlig: false, rlig: false, salt: false } });
    this.fonts[id] = f;
    return f;
  }

  // state: { rotations: number[], annots: {[i]: [...]}, ocr: {[i]: {src, rot, words}} }
  async save(state) {
    const doc = this.doc;
    const ctx = doc.context;
    this.stripLayers();
    const helv = await this.font('sans', false);
    const used = new Set();
    for (const k in state.annots) for (const a of state.annots[k]) if (a.t === 'tx') used.add((FONTS[a.font] ? a.font : 'sans') + '|' + (a.bold ? 1 : 0));
    const fonts = {};
    for (const u of used) {
      const [k, b] = u.split('|');
      fonts[u] = { font: await this.font(k, b === '1'), name: 'SkF_' + k + (b === '1' ? 'B' : '') };
    }
    const pages = doc.getPages();
    const gs = ctx.obj({ Type: 'ExtGState', BM: 'Multiply', CA: 1, ca: 1 });

    pages.forEach((page, i) => {
      const rot = state.rotations[i];
      if (rot != null && ((page.getRotation().angle % 360) + 360) % 360 !== rot) page.setRotation(degrees(rot));
      const annots = state.annots[i] || [];
      const ocr = state.ocr[i];
      const ops = [];
      const pageFonts = new Map();
      if (ocr && ocr.src === 'ocr' && ocr.words.length) { ops.push(invisibleText(ocr, helv, 'SkF_sans')); pageFonts.set('SkF_sans', helv); }
      for (const a of annots) {
        if (a.t === 'tx') {
          const f = fonts[(FONTS[a.font] ? a.font : 'sans') + '|' + (a.bold ? 1 : 0)];
          pageFonts.set(f.name, f.font);
          ops.push(textOps(a, f.font, f.name));
        } else ops.push(annotOps(a));
      }
      const body = ops.filter(Boolean).join('\n');
      if (!body) return;

      const { Resources, Contents } = page.node.normalizedEntries();
      const fd = Resources.lookup(PDFName.of('Font'), PDFDict);
      for (const [name, f] of pageFonts) fd.set(PDFName.of(name), f.ref);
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

const encCaches = new WeakMap();
function safeHex(font, text) {
  let cache = encCaches.get(font);
  if (!cache) encCaches.set(font, (cache = new Map()));
  let out = '';
  for (const ch of text) {
    let ok = cache.get(ch);
    if (ok === undefined) {
      try { font.encodeText(ch); ok = true; } catch { ok = false; }
      cache.set(ch, ok);
    }
    out += ok ? ch : (ch === '\t' ? ' ' : '?');
  }
  return { str: out, hex: font.encodeText(out).toString() };
}

function annotOps(a) {
  switch (a.t) {
    case 'hl': {
      const rs = a.rects.map((r) => {
        let p = r.length === 8 ? [[r[0], r[1]], [r[2], r[3]], [r[4], r[5]], [r[6], r[7]]] : [[r[0], r[1]], [r[2], r[1]], [r[2], r[3]], [r[0], r[3]]];
        let area = 0;
        for (let i = 0; i < 4; i++) area += p[i][0] * p[(i + 1) % 4][1] - p[(i + 1) % 4][0] * p[i][1];
        if (area < 0) p = p.reverse();
        return `${n(p[0][0])} ${n(p[0][1])} m ${n(p[1][0])} ${n(p[1][1])} l ${n(p[2][0])} ${n(p[2][1])} l ${n(p[3][0])} ${n(p[3][1])} l h`;
      }).join(' ');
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
  }
  return '';
}

function textOps(a, font, name) {
  const lines = a.text.split('\n');
  const th = (a.rot * Math.PI) / 180;
  const c = Math.cos(th), s = Math.sin(th);
  const lh = a.size * 1.25;
  const bl = a.bl || 0.97; // Abstand Oberkante → Grundlinie (in der App gemessen)
  let out = `q ${rgb(a.color)} rg BT 0 Tr 100 Tz /${name} ${n(a.size)} Tf`;
  lines.forEach((ln, i) => {
    const d = a.size * bl + i * lh;
    const x = a.x + s * d, y = a.y - c * d;
    const { hex } = safeHex(font, ln);
    out += ` ${n(c)} ${n(s)} ${n(-s)} ${n(c)} ${n(x)} ${n(y)} Tm ${hex} Tj`;
  });
  return out + ' ET Q';
}

// Unsichtbare Textebene aus der Texterkennung, damit auch andere Programme durchsuchen/kopieren können.
function invisibleText(ocr, font, name) {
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
    const off = h * 0.2;
    const ox = org[0] - s * off, oy = org[1] + c * off;
    out += ` /${name} ${n(size)} Tf ${n(tz)} Tz ${n(c)} ${n(s)} ${n(-s)} ${n(c)} ${n(ox)} ${n(oy)} Tm ${hex} Tj`;
  }
  return out + ' 0 Tr ET Q';
}

// Papiervorlagen wie bei GoodNotes (fester Seiteninhalt)
export const TEMPLATES = { blank: 'Leer', grid: 'Kariert', lined: 'Liniert', dotted: 'Gepunktet' };
function drawTemplate(doc, page, template) {
  const { width: W, height: H } = page.getSize();
  const mm = 72 / 25.4;
  let ops = '';
  if (template === 'grid') {
    const s = 5 * mm;
    ops += '0.80 0.84 0.89 RG 0.45 w ';
    for (let x = (W % s) / 2; x <= W; x += s) ops += `${n(x)} 0 m ${n(x)} ${n(H)} l `;
    for (let y = (H % s) / 2; y <= H; y += s) ops += `0 ${n(y)} m ${n(W)} ${n(y)} l `;
    ops += 'S';
  } else if (template === 'lined') {
    const s = 8 * mm, top = 22 * mm;
    ops += '0.78 0.83 0.90 RG 0.6 w ';
    for (let y = H - top; y > 12 * mm; y -= s) ops += `${n(12 * mm)} ${n(y)} m ${n(W - 12 * mm)} ${n(y)} l `;
    ops += 'S 0.95 0.6 0.6 RG 0.6 w ' + `${n(25 * mm)} 0 m ${n(25 * mm)} ${n(H)} l S`;
  } else if (template === 'dotted') {
    const s = 5 * mm, d = 1.1;
    ops += '0.62 0.66 0.72 rg ';
    for (let x = (W % s) / 2; x <= W; x += s) for (let y = (H % s) / 2; y <= H; y += s) ops += `${n(x - d / 2)} ${n(y - d / 2)} ${n(d)} ${n(d)} re `;
    ops += 'f';
  }
  if (!ops) return;
  const ref = doc.context.register(doc.context.flateStream('q ' + ops + ' Q'));
  page.node.addContentStream(ref);
}
