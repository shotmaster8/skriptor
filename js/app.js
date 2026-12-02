// Skriptor – PDF-Editor für eingescannte Skripte.
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { PdfFile } from './pdfio.js';
import { inkOutline, hit, bbox, erasePartial, translate, straightLine, uid } from './ink.js';
import { recognize } from './ocr.js';
import * as store from './store.js';

const base = new URL('../', import.meta.url);
pdfjs.GlobalWorkerOptions.workerSrc = new URL('vendor/pdfjs/pdf.worker.min.mjs', base).href;
const PDF_OPTS = {
  cMapUrl: new URL('vendor/pdfjs/cmaps/', base).href,
  cMapPacked: true,
  standardFontDataUrl: new URL('vendor/pdfjs/standard_fonts/', base).href,
  wasmUrl: new URL('vendor/pdfjs/wasm/', base).href,
  iccUrl: new URL('vendor/pdfjs/iccs/', base).href,
};

const CSS = 96 / 72; // 100 % = echte Größe
const MAX_PIX = 16e6;
const $ = (id) => document.getElementById(id);
const el = (tag, cls, parent) => { const e = document.createElement(tag); if (cls) e.className = cls; if (parent) parent.appendChild(e); return e; };

// ---------- Farben ----------
function hsl(h, s, l) {
  s /= 100; l /= 100;
  const k = (n) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return '#' + [f(0), f(8), f(4)].map((x) => Math.round(x * 255).toString(16).padStart(2, '0')).join('');
}
const HUES = [0, 22, 40, 54, 85, 135, 168, 192, 212, 240, 272, 318];
const PALETTE = [
  ...HUES.map((h) => hsl(h, 100, 86)),
  ...HUES.map((h) => hsl(h, 95, 70)),
  ...HUES.map((h) => hsl(h, 85, 52)),
  ...HUES.map((h) => hsl(h, 80, 36)),
  ...HUES.map((h) => hsl(h, 70, 22)),
  ...Array.from({ length: 12 }, (_, i) => hsl(0, 0, 100 - i * (100 / 11))),
];

const DEFAULTS = {
  tool: 'pen',
  pen: { color: '#1d1d1f', w: 1.2, favs: ['#1d1d1f', '#0a5cd6', '#d62b2b', '#1f8a3b', '#e07b00', '#7b3fd1'] },
  marker: { color: '#ffe066', w: 12, snap: true, favs: ['#ffe066', '#a6f0a0', '#ffb3d1', '#a8d8ff', '#ffc38a', '#d4b8ff'] },
  eraser: { mode: 'stroke', r: 8 },
  text: { color: '#1d1d1f', size: 12, favs: ['#1d1d1f', '#0a5cd6', '#d62b2b', '#1f8a3b', '#e07b00', '#7b3fd1'] },
};
function loadCfg() {
  try {
    const c = JSON.parse(localStorage.getItem('skriptor.cfg') || '{}');
    const out = structuredClone(DEFAULTS);
    for (const k of Object.keys(out)) if (c[k] !== undefined) out[k] = typeof out[k] === 'object' ? { ...out[k], ...c[k] } : c[k];
    return out;
  } catch { return structuredClone(DEFAULTS); }
}
const cfg = loadCfg();
const saveCfg = () => localStorage.setItem('skriptor.cfg', JSON.stringify(cfg));

// ---------- Zustand ----------
const S = {
  pdf: null, file: null, handle: null, name: '', recentKey: null, readOnly: false,
  pages: [], pe: [], rot: [], annots: {}, ocr: {},
  zoom: 1, token: 0,
  undo: [], redo: [],
  version: 0, savedVersion: 0, saving: false, saveTimer: null,
  sel: null, // { i, ids: Set }
  editing: null,
  gesture: null,
  search: { q: '', hits: [], cur: -1 },
  current: 0, visible: new Set(),
  ocrActive: false,
};

// ---------- Hilfen ----------
function vpRect(vp, r) {
  const a = vp.convertToViewportPoint(r[0], r[1]), b = vp.convertToViewportPoint(r[2], r[3]);
  return [a[0], a[1], b[0], b[1]];
}
function toast(msg, ms = 2600) {
  const t = $('toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast.tm);
  toast.tm = setTimeout(() => (t.hidden = true), ms);
}
const annotsOf = (i) => S.annots[i] || (S.annots[i] = []);
const copyMap = (m) => { const o = {}; for (const k in m) o[k] = m[k].slice(); return o; };
const snap = () => ({ annots: copyMap(S.annots), rot: S.rot.slice() });
function pushUndo(s) {
  S.undo.push(s); if (S.undo.length > 300) S.undo.shift();
  S.redo = []; updateUndoButtons();
}
function updateUndoButtons() {
  $('btnUndo').disabled = !S.undo.length;
  $('btnRedo').disabled = !S.redo.length;
}
function restore(s) {
  const rotChanged = s.rot.some((r, i) => r !== S.rot[i]);
  S.annots = s.annots; S.rot = s.rot;
  S.sel = null;
  if (rotChanged) layout(true);
  redrawAll();
  changed();
}
function undo() {
  if (S.editing) commitEdit();
  const s = S.undo.pop(); if (!s) return;
  S.redo.push(snap()); restore(s); updateUndoButtons();
}
function redo() {
  const s = S.redo.pop(); if (!s) return;
  S.undo.push(snap()); restore(s); updateUndoButtons();
}

// ---------- Öffnen ----------
async function openHandle(handle, { askPermission = false } = {}) {
  try {
    if (askPermission && handle.requestPermission) {
      const p = await handle.requestPermission({ mode: 'readwrite' });
      if (p !== 'granted') {
        const r = await handle.queryPermission({ mode: 'read' });
        if (r !== 'granted') { toast('Kein Zugriff auf die Datei.'); return; }
      }
    }
    const f = await handle.getFile();
    await openBytes(new Uint8Array(await f.arrayBuffer()), f.name, handle);
  } catch (e) {
    console.error(e);
    if (e.name === 'NotFoundError') toast('Die Datei wurde nicht gefunden (verschoben oder gelöscht?).');
    else toast('Öffnen fehlgeschlagen: ' + e.message);
  }
}

async function openBytes(bytes, name, handle) {
  if (S.pdf) await closeDoc(false);
  const token = ++S.token;
  showEditor();
  $('docName').textContent = name;
  document.title = name.replace(/\.pdf$/i, '') + ' – Skriptor';
  setSaveState('Wird geöffnet…');

  let data = null, displayBytes = bytes;
  S.file = null; S.readOnly = false;
  try {
    const r = await PdfFile.open(bytes);
    S.file = r.file; data = r.data; displayBytes = r.displayBytes;
  } catch (e) {
    console.warn('pdf-lib konnte die Datei nicht laden', e);
    S.readOnly = true;
  }
  const pdf = await pdfjs.getDocument({ data: displayBytes.slice(), ...PDF_OPTS }).promise;
  if (token !== S.token) { pdf.destroy(); return; }
  S.pdf = pdf; S.handle = handle || null; S.name = name;
  S.pages = []; S.rot = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    const p = await pdf.getPage(i);
    S.pages.push({ proxy: p });
    S.rot.push(((p.rotate % 360) + 360) % 360);
  }
  S.annots = {}; S.ocr = {};
  if (data) {
    for (const k in data.annots || {}) if (+k < S.pages.length) S.annots[k] = data.annots[k];
    for (const k in data.ocr || {}) if (+k < S.pages.length) S.ocr[k] = data.ocr[k];
  }
  S.undo = []; S.redo = []; S.version = 0; S.savedVersion = 0; S.sel = null;
  S.search = { q: '', hits: [], cur: -1 };
  updateUndoButtons();
  $('pageCount').textContent = 'von ' + S.pages.length;
  buildPages();
  buildThumbs();
  fitWidth();
  setSaveState(S.readOnly ? 'Nur Ansicht – diese PDF kann nicht beschrieben werden' : (S.handle ? 'Gespeichert' : 'Nicht verknüpft – Speichern unter…'), S.readOnly);
  if (!S.handle && !S.readOnly) $('saveState').classList.add('link');
  checkPermission();
  // Bibliothek
  makeThumbDataUrl().then(async (thumb) => {
    if (token !== S.token) return;
    if (S.handle) S.recentKey = await store.addRecent({ name, handle: S.handle, time: Date.now(), thumb, pages: S.pages.length });
  });
  startOcr(token);
}

async function makeThumbDataUrl() {
  try {
    const p = S.pages[0].proxy;
    const vp0 = p.getViewport({ scale: 1, rotation: S.rot[0] });
    const vp = p.getViewport({ scale: 300 / vp0.width, rotation: S.rot[0] });
    const c = document.createElement('canvas');
    c.width = Math.round(vp.width); c.height = Math.round(vp.height);
    await p.render({ canvas: c, viewport: vp }).promise;
    return c.toDataURL('image/jpeg', 0.72);
  } catch { return null; }
}

async function closeDoc(toHome = true) {
  if (S.editing) commitEdit();
  if (S.version !== S.savedVersion) await saveNow();
  S.token++;
  if (S.pdf) { try { await S.pdf.destroy(); } catch {} }
  S.pdf = null; S.file = null; S.handle = null; S.pages = []; S.pe = [];
  $('pages').innerHTML = ''; $('thumbs').innerHTML = '';
  $('ocrPill').hidden = true; $('permBanner').hidden = true;
  closeSearch();
  if (toHome) { showHome(); document.title = 'Skriptor'; }
}

function showEditor() { $('home').hidden = true; $('editor').hidden = false; }
async function showHome() {
  $('editor').hidden = true; $('home').hidden = false;
  renderRecent();
}

// ---------- Speichern ----------
function setSaveState(text, err = false) {
  const s = $('saveState');
  s.textContent = text; s.classList.toggle('err', !!err); s.classList.remove('link');
}
function changed(delay = 1500) {
  S.version++;
  if (S.readOnly) return;
  if (S.handle) setSaveState('Bearbeitet');
  clearTimeout(S.saveTimer);
  S.saveTimer = setTimeout(saveNow, delay);
  scheduleThumbRefresh();
}
async function checkPermission() {
  if (!S.handle || S.readOnly || !S.handle.queryPermission) { $('permBanner').hidden = true; return true; }
  const p = await S.handle.queryPermission({ mode: 'readwrite' });
  $('permBanner').hidden = p === 'granted';
  return p === 'granted';
}
async function saveNow() {
  clearTimeout(S.saveTimer);
  if (!S.pdf || S.readOnly || !S.file) return;
  if (S.version === S.savedVersion) return;
  if (!S.handle) { setSaveState('Nicht gespeichert – Speichern unter…', true); $('saveState').classList.add('link'); return; }
  if (S.saving) { S.saveAgain = true; return; }
  if (!(await checkPermission())) { setSaveState('Nicht gespeichert – Erlaubnis fehlt', true); return; }
  S.saving = true;
  const v = S.version;
  setSaveState('Speichert…');
  try {
    const bytes = await S.file.save({ rotations: S.rot.slice(), annots: copyMap(S.annots), ocr: { ...S.ocr } });
    const w = await S.handle.createWritable();
    await w.write(bytes);
    await w.close();
    S.savedVersion = v;
    setSaveState(S.version === v ? 'Gespeichert' : 'Bearbeitet');
    if (S.recentKey) store.updateRecent(S.recentKey, { time: Date.now() });
  } catch (e) {
    console.error(e);
    setSaveState('Speichern fehlgeschlagen', true);
    toast('Speichern fehlgeschlagen: ' + (e.message || e));
  } finally {
    S.saving = false;
    if (S.saveAgain || S.version !== S.savedVersion) { S.saveAgain = false; clearTimeout(S.saveTimer); S.saveTimer = setTimeout(saveNow, 1500); }
  }
}
async function saveAs() {
  if (!window.showSaveFilePicker) { toast('Dein Browser unterstützt kein direktes Speichern. Bitte Chrome oder Edge verwenden.'); return; }
  try {
    const h = await window.showSaveFilePicker({ suggestedName: S.name, types: [{ description: 'PDF', accept: { 'application/pdf': ['.pdf'] } }] });
    S.handle = h; S.name = h.name; $('docName').textContent = h.name;
    S.savedVersion = -1;
    await saveNow();
    S.recentKey = await store.addRecent({ name: h.name, handle: h, time: Date.now(), thumb: await makeThumbDataUrl(), pages: S.pages.length });
  } catch (e) { if (e.name !== 'AbortError') toast(e.message); }
}

// ---------- Seiten-DOM ----------
let io = null;
function buildPages() {
  const host = $('pages');
  host.innerHTML = '';
  S.pe = [];
  if (io) io.disconnect();
  io = new IntersectionObserver(onIntersect, { root: $('viewer'), rootMargin: '1200px 600px' });
  S.visible = new Set();
  S.pages.forEach((_, i) => {
    const d = el('div', 'page', host);
    d.dataset.i = i;
    const cPdf = el('canvas', 'c-pdf', d);
    const cHl = el('canvas', 'c-hl', d);
    const cInk = el('canvas', 'c-ink', d);
    const cLive = el('canvas', 'c-live', d);
    const txt = el('div', 'txt-layer', d);
    const sel = el('div', 'sel-layer', d);
    const num = el('div', 'page-num', d); num.textContent = i + 1;
    S.pe.push({ el: d, cPdf, cHl, cInk, cLive, txt, sel, vp: null, key: null, annKey: null, rendering: false });
    io.observe(d);
  });
}

function onIntersect(entries) {
  for (const e of entries) {
    const i = +e.target.dataset.i;
    if (e.isIntersecting) { S.visible.add(i); drawAnnots(i); renderText(i); renderOverlay(i); }
    else { S.visible.delete(i); releasePage(i); }
  }
  pump();
}

function releasePage(i) {
  const pe = S.pe[i]; if (!pe) return;
  if (pe.task) { try { pe.task.cancel(); } catch {} }
  for (const c of [pe.cPdf, pe.cHl, pe.cInk, pe.cLive]) { c.width = 0; c.height = 0; }
  pe.key = null; pe.annKey = null;
}

function layout(keepAnchor = false) {
  const v = $('viewer');
  const midY = v.scrollTop + v.clientHeight / 2;
  let anchorPage = S.current, anchorFrac = 0;
  if (keepAnchor && S.pe[anchorPage]) {
    const pe = S.pe[anchorPage];
    anchorFrac = (midY - pe.el.offsetTop) / Math.max(1, pe.el.offsetHeight);
  }
  S.pages.forEach((p, i) => {
    const vp = p.proxy.getViewport({ scale: S.zoom * CSS, rotation: S.rot[i] });
    const pe = S.pe[i];
    pe.vp = vp;
    pe.el.style.width = vp.width + 'px';
    pe.el.style.height = vp.height + 'px';
  });
  if (keepAnchor && S.pe[anchorPage]) {
    const pe = S.pe[anchorPage];
    v.scrollTop = pe.el.offsetTop + anchorFrac * pe.el.offsetHeight - v.clientHeight / 2;
  }
  $('zoomVal').textContent = Math.round(S.zoom * 100) + ' %';
}

function redrawAll() {
  for (const i of S.visible) { S.pe[i].annKey = null; drawAnnots(i); renderText(i); renderOverlay(i); }
  pump();
}

let pumping = 0;
function pump() {
  if (pumping >= 2) return;
  const order = [...S.visible].sort((a, b) => Math.abs(a - S.current) - Math.abs(b - S.current));
  for (const i of order) {
    const pe = S.pe[i];
    if (!pe || pe.rendering) continue;
    if (pe.key === keyOf(i)) continue;
    pumping++;
    renderPage(i).finally(() => { pumping--; pump(); });
    if (pumping >= 2) return;
  }
}
const keyOf = (i) => S.zoom.toFixed(3) + '|' + S.rot[i];

async function renderPage(i) {
  const pe = S.pe[i];
  const key = keyOf(i);
  pe.rendering = true;
  try {
    const dpr = window.devicePixelRatio || 1;
    const proxy = S.pages[i].proxy;
    let scale = S.zoom * CSS * dpr;
    const v0 = proxy.getViewport({ scale, rotation: S.rot[i] });
    if (v0.width * v0.height > MAX_PIX) scale *= Math.sqrt(MAX_PIX / (v0.width * v0.height));
    const vp = proxy.getViewport({ scale, rotation: S.rot[i] });
    const c = document.createElement('canvas');
    c.width = Math.floor(vp.width); c.height = Math.floor(vp.height);
    c.className = 'c-pdf';
    const task = proxy.render({ canvas: c, viewport: vp });
    pe.task = task;
    await task.promise;
    if (!S.visible.has(i)) return;
    pe.cPdf.replaceWith(c);
    pe.cPdf = c;
    pe.key = key;
  } catch (e) {
    if (e?.name !== 'RenderingCancelledException') console.warn('Render', i, e);
  } finally {
    pe.rendering = false; pe.task = null;
  }
}

// ---------- Anmerkungen zeichnen ----------
function annCanvasScale(pe) {
  const dpr = window.devicePixelRatio || 1;
  const w = pe.vp.width, h = pe.vp.height;
  return Math.min(dpr, Math.sqrt(MAX_PIX / (w * h)));
}
function prepCanvas(c, pe) {
  const k = annCanvasScale(pe);
  const W = Math.floor(pe.vp.width * k), H = Math.floor(pe.vp.height * k);
  if (c.width !== W || c.height !== H) { c.width = W; c.height = H; }
  const ctx = c.getContext('2d');
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, W, H);
  const t = pe.vp.transform;
  ctx.setTransform(t[0] * k, t[1] * k, t[2] * k, t[3] * k, t[4] * k, t[5] * k);
  return ctx;
}

function drawAnnots(i) {
  const pe = S.pe[i];
  if (!pe || !pe.vp || !S.visible.has(i)) return;
  const hl = prepCanvas(pe.cHl, pe);
  const ink = prepCanvas(pe.cInk, pe);
  paintAnnots(hl, ink, annotsOf(i));
}

function paintAnnots(hl, ink, list) {
  for (const a of list) {
    if (a.t === 'hl') paintHl(hl, a);
    else if (a.t === 'mk') paintMk(hl, a);
    else if (a.t === 'ink') paintInk(ink, a);
  }
}
function paintHl(ctx, a) {
  ctx.fillStyle = a.color;
  for (const r of a.rects) ctx.fillRect(r[0], r[1], r[2] - r[0], r[3] - r[1]);
}
function paintMk(ctx, a) {
  if (a.pts.length < 1) return;
  ctx.strokeStyle = a.color; ctx.lineWidth = a.w; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  ctx.beginPath();
  ctx.moveTo(a.pts[0][0], a.pts[0][1]);
  if (a.pts.length === 1) ctx.lineTo(a.pts[0][0] + 0.01, a.pts[0][1]);
  for (let k = 1; k < a.pts.length; k++) ctx.lineTo(a.pts[k][0], a.pts[k][1]);
  ctx.stroke();
}
function paintInk(ctx, a) {
  const o = inkOutline(a);
  if (o.length < 3) return;
  ctx.fillStyle = a.color;
  ctx.beginPath();
  ctx.moveTo(o[0][0], o[0][1]);
  for (let k = 1; k < o.length; k++) ctx.lineTo(o[k][0], o[k][1]);
  ctx.closePath();
  ctx.fill();
}

// Textfelder als HTML (gut editierbar)
function renderText(i) {
  const pe = S.pe[i];
  if (!pe || !pe.vp) return;
  const keep = S.editing && S.editing.i === i ? S.editing.el : null;
  for (const c of [...pe.txt.children]) if (c !== keep) c.remove();
  for (const a of annotsOf(i)) {
    if (a.t !== 'tx') continue;
    if (S.editing && S.editing.id === a.id) continue;
    const d = el('div', 'tbox', pe.txt);
    styleTbox(d, a, i);
    d.textContent = a.text;
    measureTbox(d, a, i);
  }
}
function styleTbox(d, a, i) {
  const pe = S.pe[i];
  const [x, y] = pe.vp.convertToViewportPoint(a.x, a.y);
  d.style.left = x + 'px'; d.style.top = y + 'px';
  d.style.fontSize = a.size * pe.vp.scale + 'px';
  d.style.color = a.color;
  d.style.transform = `rotate(${(S.rot[i] - a.rot + 360) % 360}deg)`;
}
function measureTbox(d, a, i) {
  const sc = S.pe[i].vp.scale;
  const w = Math.max(d.offsetWidth, 4) / sc, h = Math.max(d.offsetHeight, a.size * 1.25) / sc;
  const th = (a.rot * Math.PI) / 180, c = Math.cos(th), s = Math.sin(th);
  const pts = [[0, 0], [w, 0], [0, h], [w, h]].map(([u, v]) => [a.x + c * u + s * v, a.y + s * u - c * v]);
  a._bbox = [Math.min(...pts.map((p) => p[0])), Math.min(...pts.map((p) => p[1])), Math.max(...pts.map((p) => p[0])), Math.max(...pts.map((p) => p[1]))];
}

// Auswahl- und Suchmarkierungen
function renderOverlay(i) {
  const pe = S.pe[i];
  if (!pe || !pe.vp) return;
  pe.sel.innerHTML = '';
  const box = (r, cls) => {
    const q = vpRect(pe.vp, r);
    const d = el('div', cls, pe.sel);
    const x0 = Math.min(q[0], q[2]), y0 = Math.min(q[1], q[3]);
    d.style.left = x0 + 'px'; d.style.top = y0 + 'px';
    d.style.width = Math.abs(q[2] - q[0]) + 'px'; d.style.height = Math.abs(q[3] - q[1]) + 'px';
    return d;
  };
  S.search.hits.forEach((h, k) => {
    if (h.i !== i) return;
    for (const r of h.rects) box(r, 'search-hit' + (k === S.search.cur ? ' current' : ''));
  });
  if (S.sel && S.sel.i === i) {
    for (const a of annotsOf(i)) {
      if (!S.sel.ids.has(a.id)) continue;
      const b = bbox(a);
      const pad = 3 / pe.vp.scale;
      box([b[0] - pad, b[1] - pad, b[2] + pad, b[3] + pad], 'sel-box');
    }
  }
  if (S.gesture && S.gesture.marquee && S.gesture.i === i) {
    const m = S.gesture.marquee;
    box([Math.min(m[0], m[2]), Math.min(m[1], m[3]), Math.max(m[0], m[2]), Math.max(m[1], m[3])], 'marquee');
  }
}

// ---------- Zoom ----------
function setZoom(z, anchor) {
  z = Math.max(0.25, Math.min(6, z));
  if (Math.abs(z - S.zoom) < 1e-4) return;
  const v = $('viewer');
  const r = v.getBoundingClientRect();
  const ax = anchor ? anchor.x - r.left : v.clientWidth / 2;
  const ay = anchor ? anchor.y - r.top : v.clientHeight / 2;
  const cx = v.scrollLeft + ax, cy = v.scrollTop + ay;
  const ratio = z / S.zoom;
  S.zoom = z;
  layout(false);
  const padTop = 76, padLeft = 40;
  v.scrollTop = padTop + (cy - padTop) * ratio - ay;
  v.scrollLeft = padLeft + (cx - padLeft) * ratio - ax;
  clearTimeout(setZoom.tm);
  // Anmerkungen & Text sofort, PDF-Neuberechnung verzögert
  for (const i of S.visible) { drawAnnots(i); renderText(i); renderOverlay(i); }
  setZoom.tm = setTimeout(pump, 160);
}
function fitWidth() {
  const v = $('viewer');
  let maxW = 0;
  S.pages.forEach((p, i) => { maxW = Math.max(maxW, p.proxy.getViewport({ scale: 1, rotation: S.rot[i] }).width); });
  const avail = v.clientWidth - 80;
  S.zoom = Math.max(0.25, Math.min(1.6, avail / (maxW * CSS)));
  layout(false);
  v.scrollTop = 0;
  v.scrollLeft = Math.max(0, (v.scrollWidth - v.clientWidth) / 2);
  redrawAll();
  updateCurrent();
}

// ---------- Aktuelle Seite ----------
function updateCurrent() {
  const v = $('viewer');
  const mid = v.scrollTop + v.clientHeight * 0.4;
  let best = S.current;
  for (const i of S.visible) {
    const e = S.pe[i].el;
    if (e.offsetTop <= mid && e.offsetTop + e.offsetHeight + 18 > mid) { best = i; break; }
  }
  if (best !== S.current || $('pageInput').value !== String(best + 1)) {
    S.current = best;
    if (document.activeElement !== $('pageInput')) $('pageInput').value = best + 1;
    document.querySelectorAll('.thumb.current').forEach((t) => t.classList.remove('current'));
    const t = $('thumbs').children[best];
    if (t) {
      t.classList.add('current');
      if (!$('sidebar').hidden) {
        const sb = $('sidebar');
        if (t.offsetTop < sb.scrollTop || t.offsetTop + t.offsetHeight > sb.scrollTop + sb.clientHeight) sb.scrollTop = t.offsetTop - sb.clientHeight / 3;
      }
    }
  }
}
function goToPage(i, yOffset = 0) {
  i = Math.max(0, Math.min(S.pages.length - 1, i));
  const v = $('viewer');
  v.scrollTop = S.pe[i].el.offsetTop - 70 + yOffset;
}

// ---------- Seitenübersicht ----------
let thumbIo = null;
const thumbState = new Map();
function buildThumbs() {
  thumbState.clear();
  const host = $('thumbs');
  host.innerHTML = '';
  if (thumbIo) thumbIo.disconnect();
  thumbIo = new IntersectionObserver((es) => {
    for (const e of es) if (e.isIntersecting) renderThumb(+e.target.dataset.i);
  }, { root: $('sidebar'), rootMargin: '400px 0px' });
  S.pages.forEach((p, i) => {
    const t = el('div', 'thumb', host);
    t.dataset.i = i;
    const b = el('div', 'thumb-box', t);
    const vp = p.proxy.getViewport({ scale: 1, rotation: S.rot[i] });
    b.style.aspectRatio = vp.width + ' / ' + vp.height;
    el('canvas', '', b);
    el('span', '', t).textContent = i + 1;
    t.onclick = () => goToPage(i);
    thumbIo.observe(t);
  });
}
async function renderThumb(i) {
  if ($('sidebar').hidden) return;
  const t = $('thumbs').children[i]; if (!t) return;
  const key = S.rot[i] + '|' + S.version;
  if (thumbState.get(i) === key || thumbState.get(i) === 'busy') return;
  thumbState.set(i, 'busy');
  try {
    const p = S.pages[i].proxy;
    const dpr = window.devicePixelRatio || 1;
    const v1 = p.getViewport({ scale: 1, rotation: S.rot[i] });
    const vp = p.getViewport({ scale: (108 * dpr) / v1.width, rotation: S.rot[i] });
    const c = document.createElement('canvas');
    c.width = Math.round(vp.width); c.height = Math.round(vp.height);
    await p.render({ canvas: c, viewport: vp }).promise;
    const ctx = c.getContext('2d');
    ctx.setTransform(...vp.transform);
    ctx.globalCompositeOperation = 'multiply';
    for (const a of annotsOf(i)) if (a.t === 'hl') paintHl(ctx, a); else if (a.t === 'mk') paintMk(ctx, a);
    ctx.globalCompositeOperation = 'source-over';
    for (const a of annotsOf(i)) if (a.t === 'ink') paintInk(ctx, a);
    const box = t.querySelector('.thumb-box');
    box.style.aspectRatio = vp.width + ' / ' + vp.height;
    box.querySelector('canvas').replaceWith(c);
    thumbState.set(i, key);
  } catch (e) { thumbState.delete(i); }
}
function scheduleThumbRefresh() {
  clearTimeout(scheduleThumbRefresh.tm);
  scheduleThumbRefresh.tm = setTimeout(() => {
    if ($('sidebar').hidden) return;
    const sb = $('sidebar');
    [...$('thumbs').children].forEach((t, i) => {
      if (t.offsetTop + t.offsetHeight > sb.scrollTop - 200 && t.offsetTop < sb.scrollTop + sb.clientHeight + 200) renderThumb(i);
    });
  }, 700);
}

// ---------- Wörter (Text der Seite) ----------
const lineCache = new WeakMap();
function wordsOf(i) { return S.ocr[i] && S.ocr[i].words && S.ocr[i].words.length ? S.ocr[i].words : null; }
function linesOf(words) {
  let m = lineCache.get(words);
  if (m) return m;
  m = new Map();
  for (const w of words) {
    const l = m.get(w[4]);
    if (!l) m.set(w[4], [w[0], w[1], w[2], w[3]]);
    else { l[0] = Math.min(l[0], w[0]); l[1] = Math.min(l[1], w[1]); l[2] = Math.max(l[2], w[2]); l[3] = Math.max(l[3], w[3]); }
  }
  lineCache.set(words, m);
  return m;
}
function rectDist(r, x, y) {
  const dx = Math.max(r[0] - x, 0, x - r[2]);
  const dy = Math.max(r[1] - y, 0, y - r[3]);
  return Math.hypot(dx, dy);
}
function wordAt(words, x, y, tol) {
  const lines = linesOf(words);
  let best = -1, bd = Infinity;
  for (let k = 0; k < words.length; k++) {
    const w = words[k];
    const l = lines.get(w[4]);
    // Wort auf Zeilenhöhe erweitern, damit man auch zwischen den Buchstaben trifft
    const horiz = l[2] - l[0] >= l[3] - l[1];
    const r = horiz ? [w[0], l[1], w[2], l[3]] : [l[0], w[1], l[2], w[3]];
    const d = rectDist(r, x, y);
    if (d < bd) { bd = d; best = k; }
  }
  return bd <= tol ? best : -1;
}
function rectsForRange(words, a, b) {
  const lines = linesOf(words);
  const lo = Math.min(a, b), hi = Math.max(a, b);
  const per = new Map();
  for (let k = lo; k <= hi; k++) {
    const w = words[k];
    const r = per.get(w[4]);
    if (!r) per.set(w[4], [w[0], w[1], w[2], w[3]]);
    else { r[0] = Math.min(r[0], w[0]); r[1] = Math.min(r[1], w[1]); r[2] = Math.max(r[2], w[2]); r[3] = Math.max(r[3], w[3]); }
  }
  const out = [];
  for (const [lid, r] of per) {
    const l = lines.get(lid);
    const horiz = l[2] - l[0] >= l[3] - l[1];
    const h = horiz ? l[3] - l[1] : l[2] - l[0];
    const pad = h * 0.12;
    out.push(horiz ? [r[0] - pad * 0.5, l[1] - pad, r[2] + pad * 0.5, l[3] + pad] : [l[0] - pad, r[1] - pad * 0.5, l[2] + pad, r[3] + pad * 0.5]);
  }
  return out;
}

// Eingebetteter Text (digitale PDFs) als Wörter
async function nativeWords(i) {
  const tc = await S.pages[i].proxy.getTextContent();
  const words = [];
  let line = 0, chars = 0, prev = null;
  for (const it of tc.items) {
    if (!('str' in it)) continue;
    const str = it.str;
    const tr = it.transform;
    const h = Math.hypot(tr[2], tr[3]) || it.height || 10;
    const len = Math.hypot(tr[0], tr[1]) || 1;
    const dx = tr[0] / len, dy = tr[1] / len;
    const ox = tr[4], oy = tr[5];
    if (prev) {
      const perp = Math.abs((ox - prev.ox) * -dy + (oy - prev.oy) * dx);
      if (prev.eol || perp > h * 0.5) line++;
    }
    prev = { ox, oy, eol: it.hasEOL };
    if (!str.trim()) continue;
    const cw = (it.width || 0) / str.length;
    const re = /\S+/g;
    let m;
    while ((m = re.exec(str))) {
      const s0 = m.index * cw, s1 = (m.index + m[0].length) * cw;
      const ux = -dy * h, uy = dx * h;
      const pts = [
        [ox + dx * s0 - ux * 0.22, oy + dy * s0 - uy * 0.22],
        [ox + dx * s1 - ux * 0.22, oy + dy * s1 - uy * 0.22],
        [ox + dx * s0 + ux * 0.85, oy + dy * s0 + uy * 0.85],
        [ox + dx * s1 + ux * 0.85, oy + dy * s1 + uy * 0.85],
      ];
      const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
      words.push([Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys), line, m[0]]);
      chars += m[0].length;
    }
  }
  return { words, chars };
}

// ---------- Texterkennung im Hintergrund ----------
function nextOcrPage() {
  const n = S.pages.length;
  for (let d = 0; d < n; d++) {
    for (const i of [S.current + d, S.current - d]) {
      if (i >= 0 && i < n && !S.ocr[i]) return i;
    }
  }
  return -1;
}
async function startOcr(token) {
  if (S.ocrActive) return;
  S.ocrActive = true;
  const pill = $('ocrPill');
  try {
    while (token === S.token) {
      const i = nextOcrPage();
      if (i < 0) break;
      try {
        const nat = await nativeWords(i);
        if (token !== S.token) break;
        if (nat.chars > 40) {
          S.ocr[i] = { src: 'native', words: nat.words };
        } else {
          pill.hidden = false;
          const done = Object.keys(S.ocr).length;
          $('ocrText').textContent = `Texterkennung · ${done} von ${S.pages.length} Seiten`;
          const words = await ocrPage(i);
          if (token !== S.token) break;
          S.ocr[i] = { src: 'ocr', rot: S.rot[i], words };
          if (!S.readOnly) { S.version++; clearTimeout(S.saveTimer); S.saveTimer = setTimeout(saveNow, S.gesture ? 4000 : 6000); }
        }
        if (S.search.q) runSearch(S.search.q, true);
      } catch (e) {
        console.warn('Texterkennung Seite', i + 1, e);
        S.ocr[i] = { src: 'err', words: [] };
        if (String(e).includes('fetch') || String(e).includes('load')) { toast('Texterkennung konnte nicht gestartet werden.'); break; }
      }
      await new Promise((r) => setTimeout(r, 30));
    }
  } finally {
    S.ocrActive = false;
    if (token === S.token) pill.hidden = true;
  }
}
async function ocrPage(i) {
  const p = S.pages[i].proxy;
  const v1 = p.getViewport({ scale: 1, rotation: S.rot[i] });
  const scale = Math.max(1.5, Math.min(4.5, 2600 / Math.max(v1.width, v1.height)));
  const vp = p.getViewport({ scale, rotation: S.rot[i] });
  const c = document.createElement('canvas');
  c.width = Math.round(vp.width); c.height = Math.round(vp.height);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
  await p.render({ canvas: c, viewport: vp }).promise;
  const words = await recognize(c, (x, y) => vp.convertToPdfPoint(x, y));
  c.width = 0; c.height = 0;
  return words;
}

// ---------- Suche ----------
function norm(s) { return s.toLocaleLowerCase('de').normalize('NFC'); }
function runSearch(q, keep = false) {
  const prevHit = keep && S.search.hits[S.search.cur];
  S.search.q = q;
  const hits = [];
  const nq = norm(q.trim()).replace(/\s+/g, ' ');
  if (nq) {
    for (let i = 0; i < S.pages.length; i++) {
      const words = wordsOf(i);
      if (!words) continue;
      let text = '';
      const map = [];
      for (let k = 0; k < words.length; k++) {
        let t = norm(words[k][5]);
        const next = words[k + 1];
        let sep = ' ';
        if (t.endsWith('-') && next && next[4] !== words[k][4] && t.length > 1) { t = t.slice(0, -1); sep = ''; }
        for (let c = 0; c < t.length; c++) map.push(k);
        text += t;
        if (sep) { text += sep; map.push(k); }
      }
      let from = 0, at;
      while ((at = text.indexOf(nq, from)) >= 0) {
        const a = map[at], b = map[at + nq.length - 1];
        hits.push({ i, a, b, rects: rectsForRange(words, a, b) });
        from = at + 1;
      }
    }
  }
  S.search.hits = hits;
  if (prevHit) {
    const k = hits.findIndex((h) => h.i === prevHit.i && h.a === prevHit.a);
    S.search.cur = k >= 0 ? k : Math.min(S.search.cur, hits.length - 1);
  } else {
    S.search.cur = hits.length ? Math.max(0, hits.findIndex((h) => h.i >= S.current)) : -1;
  }
  updateSearchCount();
  for (const i of S.visible) renderOverlay(i);
  if (!keep && S.search.cur >= 0) scrollToHit();
}
function updateSearchCount() {
  const n = S.search.hits.length;
  const pending = S.pages.length - Object.keys(S.ocr).length;
  let t = S.search.q.trim() ? (n ? `${S.search.cur + 1} von ${n}` : 'Keine Treffer') : '';
  if (S.search.q.trim() && pending > 0) t += ' …';
  $('searchCount').textContent = t;
  $('searchCount').title = pending > 0 ? `Texterkennung läuft noch für ${pending} Seiten` : '';
}
function stepSearch(d) {
  const n = S.search.hits.length; if (!n) return;
  S.search.cur = (S.search.cur + d + n) % n;
  updateSearchCount();
  scrollToHit();
  for (const i of S.visible) renderOverlay(i);
}
function scrollToHit() {
  const h = S.search.hits[S.search.cur]; if (!h) return;
  const pe = S.pe[h.i];
  const q = vpRect(pe.vp, h.rects[0]);
  const v = $('viewer');
  v.scrollTop = pe.el.offsetTop + Math.min(q[1], q[3]) - v.clientHeight / 3;
  const x = pe.el.offsetLeft + Math.min(q[0], q[2]);
  if (x < v.scrollLeft || x > v.scrollLeft + v.clientWidth - 60) v.scrollLeft = x - 80;
  renderOverlay(h.i);
}
function openSearch() {
  $('searchBar').hidden = false;
  $('btnSearch').classList.add('on');
  const inp = $('searchInput');
  inp.focus(); inp.select();
}
function closeSearch() {
  $('searchBar').hidden = true;
  $('btnSearch').classList.remove('on');
  S.search = { q: '', hits: [], cur: -1 };
  $('searchInput').value = '';
  for (const i of S.visible) renderOverlay(i);
}

// ---------- Werkzeuge & Optionen ----------
function setTool(t) {
  if (S.editing) commitEdit();
  cfg.tool = t; saveCfg();
  if (t !== 'select' && S.sel) { const i = S.sel.i; S.sel = null; renderOverlay(i); }
  document.querySelectorAll('#tools button').forEach((b) => b.classList.toggle('active', b.dataset.tool === t));
  const v = $('viewer');
  v.className = 'viewer tool-' + t;
  renderToolOptions();
  hideEraserCursor();
}

function renderToolOptions() {
  const host = $('toolOptions');
  host.innerHTML = '';
  const t = cfg.tool;
  const sep = () => el('div', 'opt-sep', host);
  if (t === 'pen' || t === 'marker' || t === 'text') {
    const c = cfg[t];
    const sw = el('div', 'swatches', host);
    for (const col of c.favs) {
      const b = el('button', 'swatch' + (col.toLowerCase() === c.color.toLowerCase() ? ' active' : ''), sw);
      b.style.background = col; b.title = col;
      b.onclick = () => pickColor(col);
    }
    if (!c.favs.some((f) => f.toLowerCase() === c.color.toLowerCase())) {
      const b = el('button', 'swatch active', sw); b.style.background = c.color;
    }
    const add = el('button', 'swatch add', sw); add.title = 'Weitere Farben';
    add.onclick = (e) => openPalette(e.currentTarget);
    sep();
  }
  if (t === 'pen' || t === 'marker') {
    const c = cfg[t];
    const presets = t === 'pen' ? [0.6, 1.2, 2.4] : [7, 12, 20];
    const ws = el('div', 'widths', host);
    presets.forEach((w, k) => {
      const b = el('button', 'width-btn' + (Math.abs(c.w - w) < 0.01 ? ' active' : ''), ws);
      const dot = el('i', '', b);
      dot.style.height = (t === 'pen' ? [2, 4, 7] : [4, 7, 11])[k] + 'px';
      dot.style.color = c.color;
      if (t === 'marker') dot.style.opacity = 0.9;
      b.onclick = () => { c.w = w; saveCfg(); renderToolOptions(); };
    });
    const r = el('input', '', host);
    r.type = 'range';
    r.min = t === 'pen' ? 0.3 : 3; r.max = t === 'pen' ? 8 : 36; r.step = t === 'pen' ? 0.1 : 0.5;
    r.value = c.w; r.title = 'Strichstärke';
    r.oninput = () => { c.w = +r.value; saveCfg(); ws.querySelectorAll('.width-btn').forEach((b) => b.classList.remove('active')); };
    if (t === 'marker') {
      sep();
      const tg = el('label', 'toggle' + (c.snap ? ' on' : ''), host);
      el('span', 'switch', tg);
      el('span', '', tg).textContent = 'Am Text einrasten';
      tg.onclick = () => { c.snap = !c.snap; saveCfg(); renderToolOptions(); };
    }
  }
  if (t === 'text') {
    el('span', 'opt-label', host).textContent = 'Größe';
    const r = el('input', '', host);
    r.type = 'range'; r.min = 6; r.max = 48; r.step = 1; r.value = cfg.text.size;
    const val = el('span', 'opt-label', host); val.textContent = cfg.text.size + ' pt';
    r.oninput = () => {
      cfg.text.size = +r.value; val.textContent = r.value + ' pt'; saveCfg();
      if (S.editing) { S.editing.a.size = +r.value; styleTbox(S.editing.el, S.editing.a, S.editing.i); }
    };
  }
  if (t === 'eraser') {
    const seg = el('div', 'segmented small', host);
    for (const [m, label] of [['stroke', 'Ganze Striche'], ['partial', 'Präzise']]) {
      const b = el('button', cfg.eraser.mode === m ? 'active' : '', seg);
      b.textContent = label;
      b.onclick = () => { cfg.eraser.mode = m; saveCfg(); renderToolOptions(); };
    }
    sep();
    const ws = el('div', 'widths', host);
    [[3, 6], [8, 11], [18, 17]].forEach(([r, px]) => {
      const b = el('button', 'width-btn' + (cfg.eraser.r === r ? ' active' : ''), ws);
      const dot = el('i', '', b);
      dot.style.width = dot.style.height = px + 'px';
      dot.style.border = '1.5px solid currentColor'; dot.style.background = 'transparent';
      b.onclick = () => { cfg.eraser.r = r; saveCfg(); renderToolOptions(); };
    });
  }
  if (t === 'select') {
    if (S.sel && S.sel.ids.size) {
      el('span', 'opt-label', host).textContent = S.sel.ids.size === 1 ? '1 Objekt ausgewählt' : S.sel.ids.size + ' Objekte ausgewählt';
      sep();
      const sw = el('div', 'swatches', host);
      const anyType = [...S.sel.ids].map((id) => annotsOf(S.sel.i).find((a) => a.id === id)).filter(Boolean);
      const isMarker = anyType.every((a) => a.t === 'hl' || a.t === 'mk');
      for (const col of (isMarker ? cfg.marker.favs : cfg.pen.favs)) {
        const b = el('button', 'swatch', sw); b.style.background = col;
        b.onclick = () => recolorSelection(col);
      }
      sep();
      const del = el('button', 'icon-btn sm', host);
      del.innerHTML = '<svg><use href="#i-trash"/></svg>'; del.title = 'Löschen (Entf)';
      del.onclick = deleteSelection;
    } else {
      el('span', 'opt-label', host).textContent = 'Objekt anklicken zum Verschieben · Rahmen ziehen für mehrere · Entf löscht';
    }
  }
}

function pickColor(col) {
  if (cfg.tool === 'select') { recolorSelection(col); return; }
  const c = cfg[cfg.tool];
  c.color = col;
  saveCfg();
  if (S.editing && cfg.tool === 'text') { S.editing.a.color = col; S.editing.el.style.color = col; }
  renderToolOptions();
}
function rememberColor(col) {
  const c = cfg[cfg.tool]; if (!c || !c.favs) return;
  if (!c.favs.some((f) => f.toLowerCase() === col.toLowerCase())) {
    c.favs = [col, ...c.favs].slice(0, 8);
  }
  pickColor(col);
}

// ---------- Popover ----------
function openPopover(anchor, build) {
  const p = $('popover');
  p.innerHTML = '';
  build(p);
  p.hidden = false;
  const r = anchor.getBoundingClientRect();
  const pr = p.getBoundingClientRect();
  let x = r.left + r.width / 2 - pr.width / 2;
  x = Math.max(8, Math.min(window.innerWidth - pr.width - 8, x));
  p.style.left = x + 'px';
  p.style.top = r.bottom + 10 + 'px';
  setTimeout(() => document.addEventListener('pointerdown', closePopoverOutside, true), 0);
}
function closePopover() { $('popover').hidden = true; document.removeEventListener('pointerdown', closePopoverOutside, true); }
function closePopoverOutside(e) { if (!$('popover').contains(e.target)) closePopover(); }

function openPalette(anchor) {
  const c = cfg[cfg.tool];
  openPopover(anchor, (p) => {
    el('div', 'palette-title', p).textContent = 'Farben';
    const g = el('div', 'palette', p);
    for (const col of PALETTE) {
      const b = el('button', 'swatch' + (col === c.color ? ' active' : ''), g);
      b.style.background = col; b.title = col;
      b.onclick = () => { rememberColor(col); closePopover(); };
    }
    const foot = el('div', 'palette-foot', p);
    el('span', '', foot).textContent = 'Eigene Farbe';
    const inp = el('input', '', foot);
    inp.type = 'color'; inp.value = c.color;
    inp.onchange = () => { rememberColor(inp.value); closePopover(); };
    const spacer = el('span', '', foot); spacer.style.flex = '1';
    const reset = el('button', 'btn ghost sm', foot); reset.textContent = 'Favoriten zurücksetzen';
    reset.onclick = () => { c.favs = DEFAULTS[cfg.tool].favs.slice(); saveCfg(); renderToolOptions(); closePopover(); };
  });
}

function openRotateMenu(anchor) {
  openPopover(anchor, (p) => {
    const item = (icon, label, fn) => {
      const b = el('button', 'menu-item', p);
      b.innerHTML = `<svg><use href="#${icon}"/></svg>`;
      el('span', '', b).textContent = label;
      b.onclick = () => { closePopover(); fn(); };
    };
    item('i-rotate', `Seite ${S.current + 1} nach rechts drehen`, () => rotatePages([S.current], 90));
    item('i-rotate-l', `Seite ${S.current + 1} nach links drehen`, () => rotatePages([S.current], -90));
    el('div', 'menu-sep', p);
    item('i-rotate', 'Alle Seiten nach rechts drehen', () => rotatePages(S.pages.map((_, i) => i), 90));
    item('i-rotate-l', 'Alle Seiten nach links drehen', () => rotatePages(S.pages.map((_, i) => i), -90));
  });
}
function rotatePages(list, d) {
  if (S.editing) commitEdit();
  pushUndo(snap());
  for (const i of list) {
    S.rot[i] = (S.rot[i] + d + 360) % 360;
    // Wenig erkannt? Dann nach dem Drehen nochmal versuchen (Scan lag wohl quer).
    if (S.ocr[i] && S.ocr[i].src === 'ocr' && S.ocr[i].words.length < 25) delete S.ocr[i];
    if (S.ocr[i] && S.ocr[i].src === 'err') delete S.ocr[i];
    const box = $('thumbs').children[i]?.querySelector('.thumb-box');
    if (box) { const vp = S.pages[i].proxy.getViewport({ scale: 1, rotation: S.rot[i] }); box.style.aspectRatio = vp.width + ' / ' + vp.height; }
  }
  layout(true);
  redrawAll();
  changed();
  thumbState.clear();
  scheduleThumbRefresh();
  startOcr(S.token);
}

// ---------- Auswahl ----------
function selectedObjs() {
  if (!S.sel) return [];
  return annotsOf(S.sel.i).filter((a) => S.sel.ids.has(a.id));
}
function deleteSelection() {
  if (!S.sel || !S.sel.ids.size) return;
  pushUndo(snap());
  const i = S.sel.i;
  S.annots[i] = annotsOf(i).filter((a) => !S.sel.ids.has(a.id));
  S.sel = null;
  drawAnnots(i); renderText(i); renderOverlay(i); renderToolOptions();
  changed();
}
function recolorSelection(col) {
  if (!S.sel || !S.sel.ids.size) return;
  pushUndo(snap());
  const i = S.sel.i;
  S.annots[i] = annotsOf(i).map((a) => (S.sel.ids.has(a.id) ? { ...a, color: col } : a));
  drawAnnots(i); renderText(i); renderOverlay(i);
  changed();
}

// ---------- Textfelder ----------
function startEdit(i, a, isNew) {
  if (S.editing) commitEdit();
  const pe = S.pe[i];
  const d = el('div', 'tbox editing', pe.txt);
  d.contentEditable = 'plaintext-only';
  d.spellcheck = true;
  d.textContent = a.text;
  S.editing = { i, id: a.id, a: { ...a }, orig: isNew ? null : a, el: d };
  styleTbox(d, S.editing.a, i);
  renderText(i);
  d.addEventListener('blur', () => setTimeout(() => { if (S.editing && S.editing.el === d) commitEdit(); }, 0));
  d.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); d.blur(); }
    e.stopPropagation();
  });
  d.addEventListener('pointerdown', (e) => e.stopPropagation());
  requestAnimationFrame(() => {
    d.focus();
    const r = document.createRange(); r.selectNodeContents(d); r.collapse(false);
    const s = getSelection(); s.removeAllRanges(); s.addRange(r);
  });
}
function commitEdit() {
  const ed = S.editing; if (!ed) return;
  S.editing = null;
  const text = ed.el.innerText.replace(/\n+$/, '');
  ed.el.remove();
  const before = snap();
  const list = annotsOf(ed.i).filter((a) => a.id !== ed.id);
  let changedNow = false;
  if (text.trim()) {
    const na = { ...ed.a, text, _bbox: undefined };
    const o = ed.orig;
    changedNow = !o || o.text !== text || o.color !== na.color || o.size !== na.size;
    // an gleicher Stelle einsetzen
    const idx = o ? annotsOf(ed.i).indexOf(o) : -1;
    if (idx >= 0) list.splice(idx, 0, na); else list.push(na);
  } else changedNow = !!ed.orig;
  if (changedNow) { pushUndo(before); S.annots[ed.i] = list; changed(); }
  renderText(ed.i); renderOverlay(ed.i);
}

// ---------- Eingabe ----------
const viewer = $('viewer');
const touches = new Map();
let spaceDown = false;

function pageFromEvent(e) {
  const d = e.target.closest && e.target.closest('.page');
  if (!d) return null;
  return +d.dataset.i;
}
function pdfPoint(i, e) {
  const pe = S.pe[i];
  const r = pe.el.getBoundingClientRect();
  const x = e.clientX - r.left, y = e.clientY - r.top;
  const p = pe.vp.convertToPdfPoint(x, y);
  return { x: p[0], y: p[1], sx: x, sy: y };
}

viewer.addEventListener('pointerdown', onDown);
viewer.addEventListener('pointermove', onMove);
viewer.addEventListener('pointerup', onUp);
viewer.addEventListener('pointercancel', onCancel);
viewer.addEventListener('pointerleave', hideEraserCursor);
viewer.addEventListener('contextmenu', (e) => { if (S.gesture) e.preventDefault(); });

function onDown(e) {
  if (!S.pdf) return;
  // Finger: scrollen/zoomen, nie zeichnen (Handballen-Erkennung)
  if (e.pointerType === 'touch') {
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (['pen', 'marker', 'eraser'].includes(cfg.tool)) {
      viewer.setPointerCapture(e.pointerId);
      if (touches.size === 2) {
        const [a, b] = [...touches.values()];
        S.pinch = { d: Math.hypot(a.x - b.x, a.y - b.y), z: S.zoom };
      }
    }
    return;
  }
  if (e.button === 1 || (e.button === 0 && spaceDown)) {
    e.preventDefault();
    S.pan = { x: e.clientX, y: e.clientY, sl: viewer.scrollLeft, st: viewer.scrollTop };
    viewer.classList.add('panning');
    viewer.setPointerCapture(e.pointerId);
    return;
  }
  const penEraser = e.pointerType === 'pen' && (e.button === 5 || (e.buttons & 32));
  if (e.button !== 0 && !penEraser) return;
  const i = pageFromEvent(e);
  if (S.editing) {
    const wasPage = S.editing.i;
    commitEdit();
    if (cfg.tool === 'text') { e.preventDefault(); return; }
    if (i == null) renderOverlay(wasPage);
  }
  if (i == null) {
    if (S.sel) { const si = S.sel.i; S.sel = null; renderOverlay(si); renderToolOptions(); }
    return;
  }
  if (!S.pe[i].vp) return;
  const tool = penEraser ? 'eraser' : cfg.tool;
  const p = pdfPoint(i, e);
  const g = { i, tool, id: e.pointerId, type: e.pointerType, start: p, last: p, before: snap(), changed: false, spath: 0 };
  S.gesture = g;

  if (tool === 'pen' || tool === 'marker') {
    e.preventDefault();
    viewer.setPointerCapture(e.pointerId);
    if (tool === 'marker' && cfg.marker.snap) {
      const words = wordsOf(i);
      const sc = S.pe[i].vp.scale;
      if (words) {
        const k = wordAt(words, p.x, p.y, 6 / sc);
        if (k >= 0) { g.snap = { words, a: k, b: k }; drawLive(); return; }
      } else if (!S.ocr[i]) {
        toast('Texterkennung für diese Seite läuft noch – Markierung ist vorerst frei.', 2200);
      }
    }
    const pr = e.pointerType === 'pen';
    g.obj = tool === 'pen'
      ? { id: uid(), t: 'ink', color: cfg.pen.color, w: cfg.pen.w, pr, pts: [[p.x, p.y, pr ? e.pressure || 0.5 : 0.5]] }
      : { id: uid(), t: 'mk', color: cfg.marker.color, w: cfg.marker.w, pts: [[p.x, p.y]] };
    g.screen = [[p.sx, p.sy]];
    armHold(g, p);
    drawLive();
  } else if (tool === 'eraser') {
    e.preventDefault();
    viewer.setPointerCapture(e.pointerId);
    eraseAt(g, p);
  } else if (tool === 'text') {
    e.preventDefault();
    const sc = S.pe[i].vp.scale;
    const hitTx = [...annotsOf(i)].reverse().find((a) => a.t === 'tx' && hit(a, p.x, p.y, 3 / sc));
    if (hitTx) startEdit(i, hitTx, false);
    else {
      const a = { id: uid(), t: 'tx', x: p.x, y: p.y, rot: S.rot[i], size: cfg.text.size, color: cfg.text.color, text: '' };
      // Klickpunkt = Mitte der ersten Zeile
      const th = (a.rot * Math.PI) / 180;
      const off = a.size * 0.62;
      a.x -= Math.sin(th) * off; a.y += Math.cos(th) * off;
      startEdit(i, a, true);
    }
    S.gesture = null;
  } else if (tool === 'select') {
    e.preventDefault();
    viewer.setPointerCapture(e.pointerId);
    const sc = S.pe[i].vp.scale;
    const list = annotsOf(i);
    const target = [...list].reverse().find((a) => hit(a, p.x, p.y, 5 / sc));
    if (e.detail === 2 && target && target.t === 'tx') { S.gesture = null; startEdit(i, target, false); return; }
    if (target) {
      if (!S.sel || S.sel.i !== i || !S.sel.ids.has(target.id)) {
        if (S.sel && S.sel.i !== i) renderOverlay(S.sel.i);
        S.sel = { i, ids: new Set([target.id]) };
      }
      g.move = { orig: list.slice() };
    } else {
      if (S.sel && S.sel.i !== i) renderOverlay(S.sel.i);
      S.sel = null;
      g.marquee = [p.x, p.y, p.x, p.y];
    }
    renderOverlay(i);
    renderToolOptions();
  }
}

function onMove(e) {
  if (e.pointerType === 'touch') {
    const t = touches.get(e.pointerId);
    if (!t || !['pen', 'marker', 'eraser'].includes(cfg.tool)) return;
    const nx = e.clientX, ny = e.clientY;
    if (touches.size >= 2 && S.pinch) {
      touches.set(e.pointerId, { x: nx, y: ny });
      const [a, b] = [...touches.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      setZoom(S.pinch.z * (d / S.pinch.d), { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
    } else {
      viewer.scrollLeft -= nx - t.x; viewer.scrollTop -= ny - t.y;
      touches.set(e.pointerId, { x: nx, y: ny });
    }
    return;
  }
  if (S.pan) {
    viewer.scrollLeft = S.pan.sl - (e.clientX - S.pan.x);
    viewer.scrollTop = S.pan.st - (e.clientY - S.pan.y);
    return;
  }
  const g = S.gesture;
  if (cfg.tool === 'eraser' || (g && g.tool === 'eraser')) showEraserCursor(e);
  if (!g || g.id !== e.pointerId) return;
  const events = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
  if (g.tool === 'pen' || g.tool === 'marker') {
    if (g.snap) {
      const p = pdfPoint(g.i, e);
      const k = wordAt(g.snap.words, p.x, p.y, Infinity);
      if (k >= 0 && k !== g.snap.b) { g.snap.b = k; drawLive(); }
      return;
    }
    for (const ce of events.length ? events : [e]) {
      const p = pdfPoint(g.i, ce);
      const ls = g.screen[g.screen.length - 1];
      g.spath += Math.hypot(p.sx - ls[0], p.sy - ls[1]);
      g.screen.push([p.sx, p.sy]);
      if (g.straight) { g.straightEnd = p; continue; }
      if (g.obj.t === 'ink') g.obj.pts.push([p.x, p.y, g.obj.pr ? ce.pressure || 0.5 : 0.5]);
      else g.obj.pts.push([p.x, p.y]);
      g.last = p;
    }
    if (g.straight) updateStraight(g);
    else {
      const p = g.last;
      if (Math.hypot(p.sx - g.holdAt.sx, p.sy - g.holdAt.sy) > 4) armHold(g, p);
    }
    scheduleLive();
  } else if (g.tool === 'eraser') {
    for (const ce of events.length ? events : [e]) eraseAt(g, pdfPoint(g.i, ce));
  } else if (g.tool === 'select') {
    const p = pdfPoint(g.i, e);
    if (g.move) {
      const dx = p.x - g.start.x, dy = p.y - g.start.y;
      if (!g.changed && Math.hypot(p.sx - g.start.sx, p.sy - g.start.sy) < 3) return;
      g.changed = true;
      S.annots[g.i] = g.move.orig.map((a) => (S.sel.ids.has(a.id) ? translate(a, dx, dy) : a));
      drawAnnots(g.i); renderText(g.i); renderOverlay(g.i);
    } else if (g.marquee) {
      g.marquee[2] = p.x; g.marquee[3] = p.y;
      renderOverlay(g.i);
    }
  }
}

function onUp(e) {
  if (e.pointerType === 'touch') { touches.delete(e.pointerId); if (touches.size < 2) S.pinch = null; return; }
  if (S.pan) { S.pan = null; viewer.classList.remove('panning'); return; }
  const g = S.gesture;
  if (!g || g.id !== e.pointerId) return;
  clearTimeout(g.holdTimer);
  S.gesture = null;
  const i = g.i;
  if (g.tool === 'pen' || g.tool === 'marker') {
    clearLive(i);
    let obj = null;
    if (g.snap) {
      obj = { id: uid(), t: 'hl', color: cfg.marker.color, rects: rectsForRange(g.snap.words, g.snap.a, g.snap.b) };
    } else {
      obj = g.obj;
      if (g.straight) obj = { ...obj };
      if (obj.pts.length === 1) { const q = obj.pts[0].slice(); q[0] += 0.01; obj.pts.push(q); }
    }
    if (obj) {
      pushUndo(g.before);
      annotsOf(i).push(obj);
      S.annots[i] = annotsOf(i).slice();
      drawAnnots(i);
      changed();
    }
  } else if (g.tool === 'eraser') {
    if (g.changed) { pushUndo(g.before); changed(); }
  } else if (g.tool === 'select') {
    if (g.move && g.changed) { pushUndo(g.before); changed(); }
    if (g.marquee) {
      const m = g.marquee;
      const r = [Math.min(m[0], m[2]), Math.min(m[1], m[3]), Math.max(m[0], m[2]), Math.max(m[1], m[3])];
      const ids = new Set();
      for (const a of annotsOf(i)) {
        const b = bbox(a);
        if (b[0] < r[2] && b[2] > r[0] && b[1] < r[3] && b[3] > r[1]) ids.add(a.id);
      }
      S.sel = ids.size ? { i, ids } : null;
    }
    renderOverlay(i);
    renderToolOptions();
  }
}
function onCancel(e) {
  if (e.pointerType === 'touch') { touches.delete(e.pointerId); S.pinch = null; return; }
  if (S.pan) { S.pan = null; viewer.classList.remove('panning'); }
  const g = S.gesture;
  if (g && g.id === e.pointerId) {
    clearTimeout(g.holdTimer);
    S.gesture = null;
    clearLive(g.i);
    if (g.changed) { pushUndo(g.before); changed(); }
  }
}

// Gerade Linie: am Ende kurz stillhalten
function armHold(g, p) {
  clearTimeout(g.holdTimer);
  g.holdAt = p;
  g.holdTimer = setTimeout(() => {
    if (S.gesture !== g || g.straight || g.spath < 18) return;
    g.straight = true;
    g.straightStart = g.start;
    g.straightEnd = g.last;
    const ps = g.obj.pts;
    g.avgPressure = g.obj.t === 'ink' ? ps.reduce((s, q) => s + (q[2] || 0.5), 0) / ps.length : 0.5;
    updateStraight(g);
    drawLive();
  }, 480);
}
function updateStraight(g) {
  const pe = S.pe[g.i];
  const a = g.straightStart, b = g.straightEnd;
  let ex = b.sx, ey = b.sy;
  const dx = ex - a.sx, dy = ey - a.sy;
  const ang = (Math.atan2(dy, dx) * 180) / Math.PI;
  const near = Math.round(ang / 90) * 90;
  if (Math.abs(ang - near) < 7) {
    const len = Math.hypot(dx, dy);
    const rad = (near * Math.PI) / 180;
    ex = a.sx + Math.cos(rad) * len; ey = a.sy + Math.sin(rad) * len;
  }
  const e = pe.vp.convertToPdfPoint(ex, ey);
  const p0 = [a.x, a.y], p1 = [e[0], e[1]];
  g.obj.pts = g.obj.t === 'ink' ? straightLine(p0, p1, g.avgPressure) : [p0, p1];
}

let liveRaf = 0;
function scheduleLive() { if (!liveRaf) liveRaf = requestAnimationFrame(() => { liveRaf = 0; drawLive(); }); }
function drawLive() {
  const g = S.gesture; if (!g) return;
  const pe = S.pe[g.i];
  const multiply = g.tool === 'marker';
  pe.cLive.classList.toggle('multiply', multiply);
  const ctx = prepCanvas(pe.cLive, pe);
  if (g.snap) {
    paintHl(ctx, { color: cfg.marker.color, rects: rectsForRange(g.snap.words, g.snap.a, g.snap.b) });
  } else if (g.obj.t === 'ink') paintInk(ctx, { ...g.obj });
  else paintMk(ctx, g.obj);
}
function clearLive(i) {
  const c = S.pe[i]?.cLive; if (!c) return;
  c.width = 0; c.height = 0;
}

// Radierer
function eraseAt(g, p) {
  const i = g.i;
  const r = cfg.eraser.r;
  const list = annotsOf(i);
  let out = null;
  for (let k = 0; k < list.length; k++) {
    const a = list[k];
    if (a.t === 'tx') { if (out) out.push(a); continue; }
    if (cfg.eraser.mode === 'stroke' || g.type === 'pen' && g.forceStroke) {
      if (hit(a, p.x, p.y, r)) { out = out || list.slice(0, k); continue; }
    } else {
      const rep = erasePartial(a, p.x, p.y, r);
      if (rep) { out = out || list.slice(0, k); out.push(...rep); continue; }
    }
    if (out) out.push(a);
  }
  if (out) {
    S.annots[i] = out;
    g.changed = true;
    drawAnnots(i);
  }
}
let eraserDot = null;
function showEraserCursor(e) {
  const i = pageFromEvent(e);
  if (i == null || !S.pe[i].vp) { hideEraserCursor(); return; }
  if (!eraserDot) eraserDot = el('div', 'eraser-cursor');
  const pe = S.pe[i];
  if (eraserDot.parentNode !== pe.el) pe.el.appendChild(eraserDot);
  const r = pe.el.getBoundingClientRect();
  const d = cfg.eraser.r * 2 * pe.vp.scale;
  eraserDot.style.width = eraserDot.style.height = d + 'px';
  eraserDot.style.left = e.clientX - r.left + 'px';
  eraserDot.style.top = e.clientY - r.top + 'px';
  eraserDot.hidden = false;
}
function hideEraserCursor() { if (eraserDot) eraserDot.hidden = true; }

// Mausrad-Zoom (auch Touchpad-Pinch)
viewer.addEventListener('wheel', (e) => {
  if (!e.ctrlKey && !e.metaKey) return;
  e.preventDefault();
  setZoom(S.zoom * Math.exp(-e.deltaY * 0.0025), { x: e.clientX, y: e.clientY });
}, { passive: false });

let scrollRaf = 0;
viewer.addEventListener('scroll', () => {
  if (scrollRaf) return;
  scrollRaf = requestAnimationFrame(() => { scrollRaf = 0; updateCurrent(); });
});

// Tastatur
document.addEventListener('keydown', (e) => {
  const tag = (e.target.tagName || '').toLowerCase();
  const typing = tag === 'input' || tag === 'textarea' || e.target.isContentEditable;
  if (e.key === ' ' && !typing) { spaceDown = true; if (S.pdf) e.preventDefault(); }
  if (!S.pdf) {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'o') { e.preventDefault(); openDialog(); }
    return;
  }
  const mod = e.ctrlKey || e.metaKey;
  if (mod && e.key.toLowerCase() === 'f') { e.preventDefault(); openSearch(); return; }
  if (mod && e.key.toLowerCase() === 's') { e.preventDefault(); if (S.handle) { S.savedVersion = -1; saveNow(); } else saveAs(); return; }
  if (mod && e.key.toLowerCase() === 'o') { e.preventDefault(); openDialog(); return; }
  if (typing) return;
  if (mod && e.key.toLowerCase() === 'z' && !e.shiftKey) { e.preventDefault(); undo(); return; }
  if (mod && (e.key.toLowerCase() === 'y' || (e.key.toLowerCase() === 'z' && e.shiftKey))) { e.preventDefault(); redo(); return; }
  if (mod && (e.key === '+' || e.key === '=')) { e.preventDefault(); setZoom(S.zoom * 1.2); return; }
  if (mod && e.key === '-') { e.preventDefault(); setZoom(S.zoom / 1.2); return; }
  if (mod && e.key === '0') { e.preventDefault(); fitWidth(); return; }
  if (mod) return;
  const map = { v: 'select', p: 'pen', m: 'marker', h: 'marker', e: 'eraser', t: 'text' };
  if (map[e.key.toLowerCase()]) { setTool(map[e.key.toLowerCase()]); return; }
  if ((e.key === 'Delete' || e.key === 'Backspace') && S.sel) { e.preventDefault(); deleteSelection(); return; }
  if (e.key === 'Escape') {
    if (!$('searchBar').hidden) closeSearch();
    if (S.sel) { const i = S.sel.i; S.sel = null; renderOverlay(i); renderToolOptions(); }
  }
  if (e.key === 'PageDown') { e.preventDefault(); goToPage(S.current + 1); }
  if (e.key === 'PageUp') { e.preventDefault(); goToPage(S.current - 1); }
});
document.addEventListener('keyup', (e) => { if (e.key === ' ') spaceDown = false; });

// ---------- Oberfläche verdrahten ----------
document.querySelectorAll('#tools button').forEach((b) => (b.onclick = () => setTool(b.dataset.tool)));
$('btnUndo').onclick = undo;
$('btnRedo').onclick = redo;
$('btnRotate').onclick = (e) => openRotateMenu(e.currentTarget);
$('btnSearch').onclick = () => ($('searchBar').hidden ? openSearch() : closeSearch());
$('btnZoomIn').onclick = () => setZoom(S.zoom * 1.2);
$('btnZoomOut').onclick = () => setZoom(S.zoom / 1.2);
$('zoomVal').onclick = fitWidth;
$('btnHome').onclick = () => closeDoc(true);
$('btnSidebar').onclick = () => {
  const sb = $('sidebar');
  sb.hidden = !sb.hidden;
  $('btnSidebar').classList.toggle('on', !sb.hidden);
  localStorage.setItem('skriptor.sidebar', sb.hidden ? '0' : '1');
  if (!sb.hidden) { thumbState.clear(); scheduleThumbRefresh(); updateCurrent(); }
  layout(true); redrawAll();
};
if (localStorage.getItem('skriptor.sidebar') === '1') { $('sidebar').hidden = false; $('btnSidebar').classList.add('on'); }
$('saveState').onclick = () => { if (!S.handle && !S.readOnly && S.pdf) saveAs(); };
$('btnGrant').onclick = async () => {
  if (!S.handle) return;
  const p = await S.handle.requestPermission({ mode: 'readwrite' });
  $('permBanner').hidden = p === 'granted';
  if (p === 'granted') { S.savedVersion = S.version === S.savedVersion ? -1 : S.savedVersion; saveNow(); }
};
let searchTm = 0;
$('searchInput').addEventListener('input', (e) => { clearTimeout(searchTm); searchTm = setTimeout(() => runSearch(e.target.value), 180); });
$('searchInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); if (S.search.q !== e.target.value) runSearch(e.target.value); else stepSearch(e.shiftKey ? -1 : 1); }
  if (e.key === 'Escape') { closeSearch(); viewer.focus(); }
});
$('searchNext').onclick = () => stepSearch(1);
$('searchPrev').onclick = () => stepSearch(-1);
$('searchClose').onclick = closeSearch;
$('pageInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { const n = parseInt(e.target.value, 10); if (n) goToPage(n - 1); e.target.blur(); }
});
$('pageInput').addEventListener('focus', (e) => e.target.select());
$('pageInput').addEventListener('blur', (e) => (e.target.value = S.current + 1));
$('btnHelp').onclick = () => $('helpDlg').showModal();
window.addEventListener('resize', () => { if (S.pdf) { layout(true); redrawAll(); } });

// Öffnen-Dialog
async function openDialog() {
  if (window.showOpenFilePicker) {
    try {
      const [h] = await window.showOpenFilePicker({ types: [{ description: 'PDF-Dokumente', accept: { 'application/pdf': ['.pdf'] } }] });
      if (h) await openHandle(h, { askPermission: true });
    } catch (e) { if (e.name !== 'AbortError') toast(e.message); }
  } else $('fileInput').click();
}
$('btnOpen').onclick = openDialog;
$('fileInput').onchange = async (e) => {
  const f = e.target.files[0]; if (!f) return;
  await openBytes(new Uint8Array(await f.arrayBuffer()), f.name, null);
  e.target.value = '';
};

// Ziehen & Ablegen
let dragDepth = 0;
document.addEventListener('dragenter', (e) => { if (e.dataTransfer?.types?.includes('Files')) { dragDepth++; document.body.classList.add('dragging'); } });
document.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('dragging'); } });
document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0; document.body.classList.remove('dragging');
  const item = [...(e.dataTransfer.items || [])].find((it) => it.kind === 'file');
  if (!item) return;
  if (item.getAsFileSystemHandle) {
    const hp = item.getAsFileSystemHandle();
    const file = item.getAsFile();
    hp.then((h) => (h && h.kind === 'file' ? openHandle(h, { askPermission: true }) : null)).catch(async () => {
      if (file) openBytes(new Uint8Array(await file.arrayBuffer()), file.name, null);
    });
  } else {
    const f = item.getAsFile();
    if (f) f.arrayBuffer().then((b) => openBytes(new Uint8Array(b), f.name, null));
  }
});

// Bibliothek
async function renderRecent() {
  const list = await store.listRecent();
  const host = $('recent');
  host.innerHTML = '';
  $('recentTitle').hidden = !list.length;
  const fmt = new Intl.DateTimeFormat('de-DE', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  for (const r of list) {
    const it = el('div', 'recent-item', host);
    const th = el('div', 'recent-thumb', it);
    if (r.thumb) { const img = el('img', '', th); img.src = r.thumb; img.alt = ''; }
    else th.innerHTML = '<svg style="width:40px;height:40px;color:var(--muted)"><use href="#i-doc"/></svg>';
    el('div', 'recent-name', it).textContent = r.name.replace(/\.pdf$/i, '');
    el('div', 'recent-date', it).textContent = fmt.format(r.time) + (r.pages ? ` · ${r.pages} S.` : '');
    const del = el('button', 'recent-del', it);
    del.title = 'Aus Liste entfernen (Datei bleibt erhalten)';
    del.innerHTML = '<svg><use href="#i-close"/></svg>';
    del.onclick = async (e) => { e.stopPropagation(); await store.removeRecent(r.key); renderRecent(); };
    it.onclick = () => openHandle(r.handle, { askPermission: true });
  }
}

// Installation
let installEvt = null;
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvt = e; $('btnInstall').hidden = false; });
$('btnInstall').onclick = async () => { if (!installEvt) return; installEvt.prompt(); await installEvt.userChoice; installEvt = null; $('btnInstall').hidden = true; };
window.addEventListener('appinstalled', () => { $('btnInstall').hidden = true; toast('Installiert! Jetzt kannst du Skriptor als Standardprogramm für PDFs wählen.', 4000); });

// Aus dem Explorer geöffnet (Dateihandler)
if ('launchQueue' in window) {
  window.launchQueue.setConsumer(async (params) => {
    if (params.files && params.files.length) await openHandle(params.files[0]);
  });
}

window.addEventListener('beforeunload', (e) => {
  if (S.pdf && S.version !== S.savedVersion && S.handle && !S.readOnly) { saveNow(); e.preventDefault(); e.returnValue = ''; }
});
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden' && S.pdf) saveNow(); });

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('sw.js').catch((e) => console.warn('SW', e));
}

setTool(cfg.tool);
updateUndoButtons();
showHome();

// Für Tests
window.__skriptor = { S, openBytes, setTool, runSearch, saveNow, cfg };
