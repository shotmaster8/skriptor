// Skriptor – PDF-Editor für eingescannte Skripte.
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { PdfFile, FONTS, TEMPLATES } from './pdfio.js';
import { inkOutline, hit, bbox, erasePartial, translate, straightLine, uid, PEN_KINDS } from './ink.js';
import { recognize, POOL_SIZE } from './ocr.js';
import { grayOf, findGutters, maskNoise, gutterAt } from './layout.js';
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
  pen: { color: '#1d1d1f', w: 1.2, kind: 'fountain', favs: ['#1d1d1f', '#0a5cd6', '#d62b2b', '#1f8a3b', '#e07b00', '#7b3fd1'] },
  marker: { color: '#ffe066', w: 12, snap: true, favs: ['#ffe066', '#a6f0a0', '#ffb3d1', '#a8d8ff', '#ffc38a', '#d4b8ff'] },
  eraser: { mode: 'stroke', r: 8 },
  text: { color: '#1d1d1f', size: 12, font: 'sans', bold: false, favs: ['#1d1d1f', '#0a5cd6', '#d62b2b', '#1f8a3b', '#e07b00', '#7b3fd1'] },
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

// ---------- Design ----------
const THEMES = { light: 'Hell', dark: 'Dunkel', goodnotes: 'GoodNotes', system: 'Automatisch' };
const mqDark = matchMedia('(prefers-color-scheme: dark)');
function themePref() { return localStorage.getItem('skriptor.theme') || 'system'; }
function applyTheme() {
  let t = themePref();
  if (t === 'system') t = mqDark.matches ? 'dark' : 'light';
  document.documentElement.dataset.theme = t;
  const col = getComputedStyle(document.documentElement).getPropertyValue('--tabbar').trim();
  document.querySelector('meta[name=theme-color]').setAttribute('content', col || '#f5f5f7');
  if (D) requestAnimationFrame(() => { layout(D, true); redrawAll(D); });
}
mqDark.addEventListener('change', applyTheme);
function openThemePicker(anchor) {
  openPopover(anchor, (p) => {
    el('div', 'palette-title', p).textContent = 'Design';
    const g = el('div', 'themes', p);
    for (const [k, label] of Object.entries(THEMES)) {
      const b = el('button', 'theme-card' + (themePref() === k ? ' active' : ''), g);
      const tp = el('span', 'tp ' + k, b);
      el('span', 'tp-bar', tp); el('span', 'tp-page', tp);
      el('span', '', b).textContent = label;
      b.onclick = () => { localStorage.setItem('skriptor.theme', k); applyTheme(); closePopover(); openThemePicker(anchor); };
    }
  });
}

// ---------- Dokumente / Tabs ----------
// Jedes geöffnete Dokument hat seinen eigenen Zustand; D ist das aktive.
const docs = [];
let D = null;
const G = { gesture: null, editing: null, pan: null, pinch: null };

function makeDoc(name, handle) {
  const host = el('div', 'pages');
  host.hidden = true;
  $('viewer').appendChild(host);
  const thumbs = el('div', 'thumbs');
  thumbs.hidden = true;
  $('thumbs').appendChild(thumbs);
  return {
    id: uid(), name, handle: handle || null, pdf: null, file: null, recentKey: null, readOnly: false, loading: true, dormant: false,
    pages: [], pe: [], rot: [], annots: {}, ocr: {}, zoom: 1,
    undo: [], redo: [], version: 0, savedVersion: 0, saving: false, saveTimer: null, saveAgain: false,
    sel: null, search: { q: '', hits: [], cur: -1 }, current: 0, visible: new Set(), ocrActive: false,
    host, thumbs, io: null, thumbIo: null, thumbState: new Map(), scroll: null, closed: false, state: '', stateErr: false,
  };
}

function renderTabs() {
  const bar = $('tabbar');
  bar.hidden = docs.length === 0;
  const host = $('tabs');
  host.innerHTML = '';
  for (const d of docs) {
    const t = el('div', 'tab' + (d === D ? ' active' : '') + (d.dormant ? ' dormant' : ''), host);
    t.title = d.name + (d.dormant ? ' – zum Öffnen klicken' : '');
    t.innerHTML = '<svg><use href="#i-doc"/></svg>';
    el('span', 'tab-name', t).textContent = d.name.replace(/\.pdf$/i, '');
    if (d.version !== d.savedVersion && d.handle && !d.readOnly) el('span', 'tab-dirty', t);
    const x = el('button', 'tab-close', t);
    x.innerHTML = '<svg><use href="#i-close"/></svg>';
    x.title = 'Tab schließen';
    x.onclick = (e) => { e.stopPropagation(); closeTab(d); };
    t.onclick = () => activate(d);
    t.onauxclick = (e) => { if (e.button === 1) closeTab(d); };
  }
  $('btnLibrary').classList.toggle('on', !D);
}

function saveTabsList() {
  store.setKV('tabs', docs.filter((d) => d.recentKey).map((d) => d.recentKey));
}

async function activate(d) {
  if (G.editing) commitEdit();
  if (D && D !== d) {
    D.scroll = { l: $('viewer').scrollLeft, t: $('viewer').scrollTop };
    D.host.hidden = true; D.thumbs.hidden = true;
  }
  closePopover();
  D = d;
  renderTabs();
  if (!d) { showHome(); document.title = 'Skriptor'; return; }
  if (d.dormant) {
    // Wiederhergestellter Tab: erst jetzt öffnen (braucht ggf. Erlaubnis per Klick)
    d.dormant = false;
    renderTabs();
    showEditor();
    d.host.hidden = false;
    const ok = await loadFromHandle(d, true);
    if (!ok) { closeTab(d, true); }
    return;
  }
  showEditor();
  d.host.hidden = false; d.thumbs.hidden = false;
  $('docName').textContent = d.name;
  document.title = d.name.replace(/\.pdf$/i, '') + ' – Skriptor';
  $('pageCount').textContent = 'von ' + (d.pages.length || 1);
  showSaveState(d);
  updateUndoButtons();
  $('searchBar').hidden = !d.search.q;
  $('searchInput').value = d.search.q;
  $('btnSearch').classList.toggle('on', !!d.search.q);
  $('ocrPill').hidden = !d.ocrActive;
  checkPermission(d);
  if (d.pdf) {
    layout(d, false);
    if (d.scroll) { $('viewer').scrollLeft = d.scroll.l; $('viewer').scrollTop = d.scroll.t; }
    redrawAll(d);
    updateCurrent(d);
  }
  renderToolOptions();
}

async function closeTab(d, silent) {
  if (G.editing && D === d) commitEdit();
  if (!silent && d.version !== d.savedVersion) {
    if (d.handle && !d.readOnly) await saveNow(d);
    else if (!d.readOnly && d.pdf) {
      const ok = await confirmPop($('tabs'), `„${d.name}“ hat ungespeicherte Änderungen. Trotzdem schließen?`, 'Schließen');
      if (!ok) return;
    }
  }
  d.closed = true;
  clearTimeout(d.saveTimer);
  if (d.io) d.io.disconnect();
  if (d.thumbIo) d.thumbIo.disconnect();
  if (d.pdf) destroyPdf(d.pdf);
  d.host.remove(); d.thumbs.remove();
  const idx = docs.indexOf(d);
  docs.splice(idx, 1);
  saveTabsList();
  if (D === d) {
    D = null;
    const next = docs[Math.min(idx, docs.length - 1)];
    await activate(next && !next.dormant ? next : null);
  } else renderTabs();
}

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
const annotsOf = (i, d = D) => d.annots[i] || (d.annots[i] = []);
const copyMap = (m) => { const o = {}; for (const k in m) o[k] = m[k].slice(); return o; };
const snap = (d = D) => ({ annots: copyMap(d.annots), rot: d.rot.slice() });
function pushUndo(s, d = D) {
  d.undo.push(s); if (d.undo.length > 300) d.undo.shift();
  d.redo = []; updateUndoButtons();
}
function updateUndoButtons() {
  $('btnUndo').disabled = !D || !D.undo.length;
  $('btnRedo').disabled = !D || !D.redo.length;
}
function restore(s) {
  const d = D;
  const rotChanged = s.rot.some((r, i) => r !== d.rot[i]);
  d.annots = s.annots; d.rot = s.rot;
  d.sel = null;
  if (rotChanged) layout(d, true);
  redrawAll(d);
  changed(d);
}
function undo() {
  if (!D) return;
  if (G.editing) commitEdit();
  const s = D.undo.pop(); if (!s) return;
  D.redo.push(snap()); restore(s); updateUndoButtons();
}
function redo() {
  if (!D) return;
  const s = D.redo.pop(); if (!s) return;
  D.undo.push(snap()); restore(s); updateUndoButtons();
}

// ---------- Öffnen ----------
async function findOpen(handle) {
  for (const d of docs) if (d.handle && handle && (await d.handle.isSameEntry(handle).catch(() => false))) return d;
  return null;
}

async function openHandle(handle, { askPermission = false } = {}) {
  const existing = await findOpen(handle);
  if (existing) { activate(existing); return; }
  const d = makeDoc(handle.name, handle);
  docs.push(d);
  await activate(d);
  d.loading = true;
  const ok = await loadFromHandle(d, askPermission);
  if (!ok) closeTab(d, true);
}

async function loadFromHandle(d, askPermission) {
  try {
    const h = d.handle;
    if (askPermission && h.requestPermission) {
      const p = await h.requestPermission({ mode: 'readwrite' });
      if (p !== 'granted') {
        const r = await h.queryPermission({ mode: 'read' });
        if (r !== 'granted') { toast('Kein Zugriff auf die Datei.'); return false; }
      }
    }
    const f = await h.getFile();
    await loadDoc(d, new Uint8Array(await f.arrayBuffer()));
    return true;
  } catch (e) {
    console.error(e);
    if (e.name === 'NotFoundError') toast('Die Datei wurde nicht gefunden (verschoben oder gelöscht?).');
    else toast('Öffnen fehlgeschlagen: ' + e.message);
    return false;
  }
}

async function openBytes(bytes, name, handle) {
  const d = makeDoc(name, handle);
  docs.push(d);
  await activate(d);
  try { await loadDoc(d, bytes); } catch (e) { console.error(e); toast('Öffnen fehlgeschlagen: ' + e.message); closeTab(d, true); }
  return d;
}

async function loadDoc(d, bytes) {
  setSaveState(d, 'Wird geöffnet…');
  let data = null, displayBytes = bytes;
  d.file = null; d.readOnly = false;
  try {
    const r = await PdfFile.open(bytes);
    d.file = r.file; data = r.data; displayBytes = r.displayBytes;
  } catch (e) {
    console.warn('pdf-lib konnte die Datei nicht laden', e);
    d.readOnly = true;
  }
  await loadPdfJs(d, displayBytes);
  if (d.closed) return;
  d.rot = d.pages.map((p) => ((p.proxy.rotate % 360) + 360) % 360);
  d.annots = {}; d.ocr = {};
  if (data) {
    for (const k in data.annots || {}) if (+k < d.pages.length) d.annots[k] = data.annots[k];
    for (const k in data.ocr || {}) if (+k < d.pages.length) d.ocr[k] = data.ocr[k];
  }
  d.loading = false;
  d.undo = []; d.redo = []; d.version = 0; d.savedVersion = 0; d.sel = null;
  buildPages(d);
  buildThumbs(d);
  if (D === d) {
    $('pageCount').textContent = 'von ' + d.pages.length;
    d.thumbs.hidden = false;
    fitWidth(d);
    updateUndoButtons();
    checkPermission(d);
  }
  setSaveState(d, d.readOnly ? 'Nur Ansicht – diese PDF kann nicht beschrieben werden' : (d.handle ? 'Gespeichert' : 'Nicht gespeichert – Speichern unter…'), d.readOnly, !d.handle && !d.readOnly);
  makeThumbDataUrl(d).then(async (thumb) => {
    if (d.closed || !d.handle) return;
    d.recentKey = await store.addRecent({ name: d.name, handle: d.handle, time: Date.now(), thumb, pages: d.pages.length });
    saveTabsList();
  });
  startOcr(d);
}

async function loadPdfJs(d, displayBytes) {
  const pdf = await pdfjs.getDocument({ data: displayBytes.slice(), ...PDF_OPTS }).promise;
  if (d.closed) { destroyPdf(pdf); return; }
  const old = d.pdf;
  d.pdf = pdf;
  d.pages = [];
  for (let i = 1; i <= pdf.numPages; i++) d.pages.push({ proxy: await pdf.getPage(i) });
  if (old) destroyPdf(old);
}

function destroyPdf(pdf) {
  try { const r = pdf.loadingTask ? pdf.loadingTask.destroy() : pdf.destroy?.(); r?.catch?.(() => {}); } catch {}
}

async function makeThumbDataUrl(d) {
  try {
    const p = d.pages[0].proxy;
    const vp0 = p.getViewport({ scale: 1, rotation: d.rot[0] });
    const vp = p.getViewport({ scale: 300 / vp0.width, rotation: d.rot[0] });
    const c = document.createElement('canvas');
    c.width = Math.round(vp.width); c.height = Math.round(vp.height);
    await p.render({ canvas: c, viewport: vp }).promise;
    return c.toDataURL('image/jpeg', 0.72);
  } catch { return null; }
}

function showEditor() { $('home').hidden = true; $('editor').hidden = false; }
function showHome() {
  $('editor').hidden = true; $('home').hidden = false;
  renderRecent();
}

// ---------- Speichern ----------
function setSaveState(d, text, err = false, link = false) {
  d.state = text; d.stateErr = err; d.stateLink = link;
  if (D === d) showSaveState(d);
}
function showSaveState(d) {
  const s = $('saveState');
  s.textContent = d.state || '';
  s.classList.toggle('err', !!d.stateErr);
  s.classList.toggle('link', !!d.stateLink);
}
function changed(d = D, delay = 1500) {
  d.version++;
  if (d.readOnly) return;
  if (d.handle) setSaveState(d, 'Bearbeitet');
  clearTimeout(d.saveTimer);
  d.saveTimer = setTimeout(() => saveNow(d), delay);
  scheduleThumbRefresh(d);
  renderTabsSoon();
}
let tabsTm = 0;
function renderTabsSoon() { clearTimeout(tabsTm); tabsTm = setTimeout(renderTabs, 200); }

async function checkPermission(d) {
  if (!d || !d.handle || d.readOnly || !d.handle.queryPermission) { if (D === d) $('permBanner').hidden = true; return true; }
  const p = await d.handle.queryPermission({ mode: 'readwrite' });
  if (D === d) $('permBanner').hidden = p === 'granted';
  return p === 'granted';
}
async function saveNow(d = D) {
  if (!d) return;
  clearTimeout(d.saveTimer);
  if (!d.pdf || d.readOnly || !d.file || d.closed) return;
  if (d.version === d.savedVersion) return;
  if (!d.handle) { setSaveState(d, 'Nicht gespeichert – Speichern unter…', true, true); return; }
  if (d.saving) { d.saveAgain = true; return; }
  if (!(await checkPermission(d))) { setSaveState(d, 'Nicht gespeichert – Erlaubnis fehlt', true); return; }
  d.saving = true;
  const v = d.version;
  setSaveState(d, 'Speichert…');
  try {
    const bytes = await d.file.save({ rotations: d.rot.slice(), annots: copyMap(d.annots), ocr: { ...d.ocr } });
    const w = await d.handle.createWritable();
    await w.write(bytes);
    await w.close();
    d.savedVersion = v;
    setSaveState(d, d.version === v ? 'Gespeichert' : 'Bearbeitet');
    if (d.recentKey) store.updateRecent(d.recentKey, { time: Date.now() });
  } catch (e) {
    console.error(e);
    setSaveState(d, 'Speichern fehlgeschlagen', true);
    toast('Speichern fehlgeschlagen: ' + (e.message || e));
  } finally {
    d.saving = false;
    renderTabsSoon();
    if (!d.closed && (d.saveAgain || d.version !== d.savedVersion)) { d.saveAgain = false; clearTimeout(d.saveTimer); d.saveTimer = setTimeout(() => saveNow(d), 1500); }
  }
}
async function saveAs(d = D) {
  if (!window.showSaveFilePicker) { toast('Dein Browser unterstützt kein direktes Speichern. Bitte Chrome oder Edge verwenden.'); return; }
  try {
    const h = await window.showSaveFilePicker({ suggestedName: d.name, types: [{ description: 'PDF', accept: { 'application/pdf': ['.pdf'] } }] });
    d.handle = h; d.name = h.name;
    if (D === d) $('docName').textContent = h.name;
    d.savedVersion = -1;
    await saveNow(d);
    d.recentKey = await store.addRecent({ name: h.name, handle: h, time: Date.now(), thumb: await makeThumbDataUrl(d), pages: d.pages.length });
    saveTabsList(); renderTabs();
  } catch (e) { if (e.name !== 'AbortError') toast(e.message); }
}

// ---------- Neues Notizbuch / Seiten einfügen ----------
async function newNotebook(template) {
  const bytes = await PdfFile.createNotebook(template);
  let handle = null;
  const name = 'Notizbuch ' + new Intl.DateTimeFormat('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' }).format(new Date()) + '.pdf';
  if (window.showSaveFilePicker) {
    try {
      handle = await window.showSaveFilePicker({ suggestedName: name, types: [{ description: 'PDF', accept: { 'application/pdf': ['.pdf'] } }] });
      const w = await handle.createWritable(); await w.write(bytes); await w.close();
    } catch (e) { if (e.name === 'AbortError') return; toast(e.message); handle = null; }
  }
  const d = await openBytes(bytes, handle ? handle.name : name, handle);
  if (d && !d.readOnly) setTool('pen');
}

async function insertPage(d, at, template) {
  if (!d.file || d.readOnly) { toast('In diese PDF können keine Seiten eingefügt werden.'); return; }
  if (G.editing) commitEdit();
  const ref = d.pages[Math.min(Math.max(at - 1, 0), d.pages.length - 1)].proxy;
  const v = ref.getViewport({ scale: 1, rotation: d.rot[Math.max(at - 1, 0)] || 0 });
  d.file.insertBlankPage(at, [v.width, v.height], template);
  const shift = (m) => { const o = {}; for (const k in m) o[+k >= at ? +k + 1 : k] = m[k]; return o; };
  d.annots = shift(d.annots);
  d.ocr = shift(d.ocr);
  d.ocr[at] = { src: 'ocr', v: OCR_VERSION, rot: 0, words: [] };
  d.rot.splice(at, 0, 0);
  await restructure(d, at);
  toast(`${TEMPLATES[template]}e Seite ${at + 1} eingefügt`);
}

async function deletePage(d, i) {
  if (!d.file || d.readOnly) return;
  if (d.pages.length <= 1) { toast('Die letzte Seite kann nicht gelöscht werden.'); return; }
  if (G.editing) commitEdit();
  d.file.removePage(i);
  const shift = (m) => { const o = {}; for (const k in m) { if (+k === i) continue; o[+k > i ? +k - 1 : k] = m[k]; } return o; };
  d.annots = shift(d.annots);
  d.ocr = shift(d.ocr);
  d.rot.splice(i, 1);
  await restructure(d, Math.min(i, d.pages.length - 2));
  toast(`Seite ${i + 1} gelöscht`);
}

async function restructure(d, focusPage) {
  // Seitenaufbau hat sich geändert → Anzeige neu laden. Rückgängig gilt nur für Anmerkungen ab hier.
  d.undo = []; d.redo = []; updateUndoButtons();
  d.sel = null;
  d.search = { q: d.search.q, hits: [], cur: -1 };
  const bytes = await d.file.displayBytes();
  await loadPdfJs(d, bytes);
  buildPages(d);
  buildThumbs(d);
  if (D === d) {
    $('pageCount').textContent = 'von ' + d.pages.length;
    layout(d, false);
    redrawAll(d);
    goToPage(focusPage, d);
    requestAnimationFrame(() => updateCurrent(d));
  }
  changed(d, 600);
  if (d.search.q) runSearch(d.search.q, true, d);
  startOcr(d);
}

// ---------- Seiten-DOM ----------
function buildPages(d) {
  const host = d.host;
  host.innerHTML = '';
  d.pe = [];
  if (d.io) d.io.disconnect();
  d.io = new IntersectionObserver((es) => onIntersect(d, es), { root: $('viewer'), rootMargin: '1200px 600px' });
  d.visible = new Set();
  d.pages.forEach((_, i) => {
    const pg = el('div', 'page', host);
    pg.dataset.i = i;
    const cPdf = el('canvas', 'c-pdf', pg);
    const cHl = el('canvas', 'c-hl', pg);
    const cInk = el('canvas', 'c-ink', pg);
    const cLive = el('canvas', 'c-live', pg);
    const txt = el('div', 'txt-layer', pg);
    const sel = el('div', 'sel-layer', pg);
    const num = el('div', 'page-num', pg); num.textContent = i + 1;
    d.pe.push({ el: pg, cPdf, cHl, cInk, cLive, txt, sel, vp: null, key: null, rendering: false });
    d.io.observe(pg);
  });
  if (!d.readOnly) {
    const add = el('button', 'add-page', host);
    add.innerHTML = '<svg><use href="#i-plus"/></svg><span>Seite hinzufügen</span>';
    add.onclick = () => openTemplatePicker(add, (t) => insertPage(d, d.pages.length, t), 'Neue Seite am Ende');
  }
}

function onIntersect(d, entries) {
  for (const e of entries) {
    const i = +e.target.dataset.i;
    if (e.isIntersecting && !d.host.hidden) { d.visible.add(i); drawAnnots(i, d); renderText(i, d); renderOverlay(i, d); }
    else { d.visible.delete(i); releasePage(d, i); }
  }
  pump(d);
}

function releasePage(d, i) {
  const pe = d.pe[i]; if (!pe) return;
  if (pe.task) { try { pe.task.cancel(); } catch {} }
  for (const c of [pe.cPdf, pe.cHl, pe.cInk, pe.cLive]) { c.width = 0; c.height = 0; }
  pe.key = null;
}

function layout(d, keepAnchor = false) {
  if (!d || !d.pdf || d.pe.length !== d.pages.length) return;
  const v = $('viewer');
  const midY = v.scrollTop + v.clientHeight / 2;
  const anchorPage = d.current;
  let anchorFrac = 0;
  if (keepAnchor && d.pe[anchorPage]) {
    const pe = d.pe[anchorPage];
    anchorFrac = (midY - pe.el.offsetTop) / Math.max(1, pe.el.offsetHeight);
  }
  d.pages.forEach((p, i) => {
    const vp = p.proxy.getViewport({ scale: d.zoom * CSS, rotation: d.rot[i] });
    const pe = d.pe[i];
    pe.vp = vp;
    pe.el.style.width = vp.width + 'px';
    pe.el.style.height = vp.height + 'px';
  });
  if (keepAnchor && d.pe[anchorPage]) {
    const pe = d.pe[anchorPage];
    v.scrollTop = pe.el.offsetTop + anchorFrac * pe.el.offsetHeight - v.clientHeight / 2;
  }
  if (D === d) $('zoomVal').textContent = Math.round(d.zoom * 100) + ' %';
}

function redrawAll(d = D) {
  if (!d) return;
  for (const i of d.visible) { drawAnnots(i, d); renderText(i, d); renderOverlay(i, d); }
  pump(d);
}

function pump(d) {
  if (!d || d.closed) return;
  d.pumping = d.pumping || 0;
  if (d.pumping >= 2) return;
  const order = [...d.visible].sort((a, b) => Math.abs(a - d.current) - Math.abs(b - d.current));
  for (const i of order) {
    const pe = d.pe[i];
    if (!pe || pe.rendering || !pe.vp) continue;
    if (pe.key === keyOf(d, i)) continue;
    d.pumping++;
    renderPage(d, i).finally(() => { d.pumping--; pump(d); });
    if (d.pumping >= 2) return;
  }
}
const keyOf = (d, i) => d.zoom.toFixed(3) + '|' + d.rot[i];

async function renderPage(d, i) {
  const pe = d.pe[i];
  const key = keyOf(d, i);
  pe.rendering = true;
  try {
    const dpr = window.devicePixelRatio || 1;
    const proxy = d.pages[i].proxy;
    let scale = d.zoom * CSS * dpr;
    const v0 = proxy.getViewport({ scale, rotation: d.rot[i] });
    if (v0.width * v0.height > MAX_PIX) scale *= Math.sqrt(MAX_PIX / (v0.width * v0.height));
    const vp = proxy.getViewport({ scale, rotation: d.rot[i] });
    const c = document.createElement('canvas');
    c.width = Math.floor(vp.width); c.height = Math.floor(vp.height);
    c.className = 'c-pdf';
    const task = proxy.render({ canvas: c, viewport: vp });
    pe.task = task;
    await task.promise;
    if (!d.visible.has(i) || d.pe[i] !== pe) return;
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
  return Math.min(dpr, Math.sqrt(MAX_PIX / (pe.vp.width * pe.vp.height)));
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

function drawAnnots(i, d = D) {
  const pe = d.pe[i];
  if (!pe || !pe.vp || !d.visible.has(i)) return;
  const hl = prepCanvas(pe.cHl, pe);
  const ink = prepCanvas(pe.cInk, pe);
  for (const a of annotsOf(i, d)) {
    if (a.t === 'hl') paintHl(hl, a);
    else if (a.t === 'mk') paintMk(hl, a);
    else if (a.t === 'ink') paintInk(ink, a);
  }
}
// Markierungsfläche als Punktliste, immer gleich herum (sonst entstehen beim gemeinsamen Füllen Löcher)
function hlPoly(r) {
  const p = r.length === 8 ? [[r[0], r[1]], [r[2], r[3]], [r[4], r[5]], [r[6], r[7]]] : [[r[0], r[1]], [r[2], r[1]], [r[2], r[3]], [r[0], r[3]]];
  let area = 0;
  for (let i = 0; i < 4; i++) { const a = p[i], b = p[(i + 1) % 4]; area += a[0] * b[1] - b[0] * a[1]; }
  return area < 0 ? p.reverse() : p;
}
function paintHl(ctx, a) {
  ctx.fillStyle = a.color;
  ctx.beginPath();
  for (const r of a.rects) {
    const p = hlPoly(r);
    ctx.moveTo(p[0][0], p[0][1]); ctx.lineTo(p[1][0], p[1][1]); ctx.lineTo(p[2][0], p[2][1]); ctx.lineTo(p[3][0], p[3][1]); ctx.closePath();
  }
  ctx.fill('nonzero');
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
const fontCss = (a) => (FONTS[a.font] || FONTS.sans).css;
function renderText(i, d = D) {
  const pe = d.pe[i];
  if (!pe || !pe.vp) return;
  const keep = G.editing && G.editing.d === d && G.editing.i === i ? G.editing.el : null;
  for (const c of [...pe.txt.children]) if (c !== keep) c.remove();
  for (const a of annotsOf(i, d)) {
    if (a.t !== 'tx') continue;
    if (keep && G.editing.id === a.id) continue;
    const t = el('div', 'tbox', pe.txt);
    styleTbox(t, a, i, d);
    t.textContent = a.text;
    measureTbox(t, a, i, d);
  }
}
function styleTbox(t, a, i, d = D) {
  const pe = d.pe[i];
  const [x, y] = pe.vp.convertToViewportPoint(a.x, a.y);
  t.style.left = x + 'px'; t.style.top = y + 'px';
  t.style.fontSize = a.size * pe.vp.scale + 'px';
  t.style.fontFamily = fontCss(a);
  t.style.fontWeight = a.bold ? '700' : '400';
  t.style.color = a.color;
  t.style.transform = `rotate(${(d.rot[i] - a.rot + 360) % 360}deg)`;
}
function measureTbox(t, a, i, d = D) {
  const sc = d.pe[i].vp.scale;
  const w = Math.max(t.offsetWidth, 4) / sc, h = Math.max(t.offsetHeight, a.size * 1.25) / sc;
  const th = (a.rot * Math.PI) / 180, c = Math.cos(th), s = Math.sin(th);
  const pts = [[0, 0], [w, 0], [0, h], [w, h]].map(([u, v]) => [a.x + c * u + s * v, a.y + s * u - c * v]);
  a._bbox = [Math.min(...pts.map((p) => p[0])), Math.min(...pts.map((p) => p[1])), Math.max(...pts.map((p) => p[0])), Math.max(...pts.map((p) => p[1]))];
}
// Abstand Oberkante → Grundlinie, im Browser gemessen (damit die PDF exakt gleich aussieht)
const blCache = new Map();
function baselineRatio(font, bold) {
  const key = font + (bold ? 'B' : '');
  if (blCache.has(key)) return blCache.get(key);
  const box = el('div', '', document.body);
  box.style.cssText = `position:absolute;left:-9999px;top:0;font-size:100px;line-height:1.25;white-space:pre;font-family:${(FONTS[font] || FONTS.sans).css};font-weight:${bold ? 700 : 400}`;
  box.textContent = 'Hg';
  const m = el('span', '', box);
  m.style.cssText = 'display:inline-block;width:1px;height:0;vertical-align:baseline';
  const r = (m.getBoundingClientRect().top - box.getBoundingClientRect().top) / 100;
  box.remove();
  if (r > 0.5 && r < 1.5) blCache.set(key, r);
  return r > 0.5 && r < 1.5 ? r : 0.97;
}
document.fonts.ready.then(() => {
  for (const f of Object.keys(FONTS)) for (const b of [false, true]) document.fonts.load(`${b ? 700 : 400} 20px ${FONTS[f].css}`).catch(() => {});
});

// Auswahl- und Suchmarkierungen
function renderOverlay(i, d = D) {
  const pe = d.pe[i];
  if (!pe || !pe.vp) return;
  pe.sel.innerHTML = '';
  const box = (r, cls) => {
    if (r.length === 8) { const xs = [r[0], r[2], r[4], r[6]], ys = [r[1], r[3], r[5], r[7]]; r = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]; }
    const q = vpRect(pe.vp, r);
    const b = el('div', cls, pe.sel);
    b.style.left = Math.min(q[0], q[2]) + 'px'; b.style.top = Math.min(q[1], q[3]) + 'px';
    b.style.width = Math.abs(q[2] - q[0]) + 'px'; b.style.height = Math.abs(q[3] - q[1]) + 'px';
  };
  d.search.hits.forEach((h, k) => {
    if (h.i !== i) return;
    for (const r of h.rects) box(r, 'search-hit' + (k === d.search.cur ? ' current' : ''));
  });
  if (d.sel && d.sel.i === i) {
    for (const a of annotsOf(i, d)) {
      if (!d.sel.ids.has(a.id)) continue;
      const b = bbox(a);
      const pad = 3 / pe.vp.scale;
      box([b[0] - pad, b[1] - pad, b[2] + pad, b[3] + pad], 'sel-box');
    }
  }
  const g = G.gesture;
  if (g && g.marquee && g.i === i && g.d === d) {
    const m = g.marquee;
    box([Math.min(m[0], m[2]), Math.min(m[1], m[3]), Math.max(m[0], m[2]), Math.max(m[1], m[3])], 'marquee');
  }
}

// ---------- Zoom ----------
function setZoom(z, anchor) {
  const d = D; if (!d || !d.pdf) return;
  z = Math.max(0.25, Math.min(6, z));
  if (Math.abs(z - d.zoom) < 1e-4) return;
  const v = $('viewer');
  const r = v.getBoundingClientRect();
  const ax = anchor ? anchor.x - r.left : v.clientWidth / 2;
  const ay = anchor ? anchor.y - r.top : v.clientHeight / 2;
  const cx = v.scrollLeft + ax, cy = v.scrollTop + ay;
  const ratio = z / d.zoom;
  d.zoom = z;
  layout(d, false);
  const padTop = parseFloat(getComputedStyle(d.host).paddingTop) || 0, padLeft = 40;
  v.scrollTop = padTop + (cy - padTop) * ratio - ay;
  v.scrollLeft = padLeft + (cx - padLeft) * ratio - ax;
  clearTimeout(setZoom.tm);
  for (const i of d.visible) { drawAnnots(i, d); renderText(i, d); renderOverlay(i, d); }
  setZoom.tm = setTimeout(() => pump(d), 160);
}
function fitWidth(d = D) {
  if (!d || !d.pdf) return;
  const v = $('viewer');
  let maxW = 0;
  d.pages.forEach((p, i) => { maxW = Math.max(maxW, p.proxy.getViewport({ scale: 1, rotation: d.rot[i] }).width); });
  const avail = v.clientWidth - 80;
  d.zoom = Math.max(0.25, Math.min(1.6, avail / (maxW * CSS)));
  layout(d, false);
  v.scrollTop = 0;
  v.scrollLeft = Math.max(0, (v.scrollWidth - v.clientWidth) / 2);
  redrawAll(d);
  updateCurrent(d);
}

// ---------- Aktuelle Seite ----------
function updateCurrent(d = D) {
  if (!d || !d.pe.length) return;
  const v = $('viewer');
  const mid = v.scrollTop + v.clientHeight * 0.4;
  let best = d.current;
  let lo = 0, hi = d.pe.length - 1;
  while (lo <= hi) { // Seiten sind nach Position sortiert → binäre Suche
    const m = (lo + hi) >> 1, e = d.pe[m].el;
    if (e.offsetTop + e.offsetHeight + 18 <= mid) lo = m + 1;
    else if (e.offsetTop > mid) hi = m - 1;
    else { best = m; break; }
  }
  if (lo > hi) best = Math.max(0, Math.min(lo, d.pe.length - 1));
  best = Math.min(best, d.pages.length - 1);
  d.current = best;
  if (document.activeElement !== $('pageInput')) $('pageInput').value = best + 1;
  d.thumbs.querySelectorAll('.thumb.current').forEach((t) => t.classList.remove('current'));
  const t = d.thumbs.children[best];
  if (t) {
    t.classList.add('current');
    if (!$('sidebar').hidden) {
      const sb = $('sidebar');
      if (t.offsetTop < sb.scrollTop || t.offsetTop + t.offsetHeight > sb.scrollTop + sb.clientHeight) sb.scrollTop = t.offsetTop - sb.clientHeight / 3;
    }
  }
}
function goToPage(i, d = D) {
  i = Math.max(0, Math.min(d.pages.length - 1, i));
  const top = parseFloat(getComputedStyle(d.host).paddingTop) || 0;
  $('viewer').scrollTop = d.pe[i].el.offsetTop - Math.min(top, 70) + 4;
}

// ---------- Seitenübersicht ----------
function buildThumbs(d) {
  d.thumbState.clear();
  const host = d.thumbs;
  host.innerHTML = '';
  if (d.thumbIo) d.thumbIo.disconnect();
  d.thumbIo = new IntersectionObserver((es) => {
    for (const e of es) if (e.isIntersecting) renderThumb(d, +e.target.dataset.i);
  }, { root: $('sidebar'), rootMargin: '400px 0px' });
  d.pages.forEach((p, i) => {
    const t = el('div', 'thumb', host);
    t.dataset.i = i;
    const b = el('div', 'thumb-box', t);
    const vp = p.proxy.getViewport({ scale: 1, rotation: d.rot[i] });
    b.style.aspectRatio = vp.width + ' / ' + vp.height;
    el('canvas', '', b);
    el('span', '', t).textContent = i + 1;
    if (!d.readOnly) {
      const acts = el('div', 'thumb-acts', b);
      const mk = (icon, title, fn, cls = '') => {
        const x = el('button', cls, acts);
        x.innerHTML = `<svg><use href="#${icon}"/></svg>`; x.title = title;
        x.onclick = (e) => { e.stopPropagation(); fn(x); };
      };
      mk('i-rotate', 'Seite drehen', () => { d.current = i; rotatePages([i], 90); });
      mk('i-trash', 'Seite löschen', async (x) => {
        const ok = await confirmPop(x, `Seite ${i + 1} wirklich löschen? Das lässt sich nicht rückgängig machen.`, 'Löschen');
        if (ok) deletePage(d, i);
      }, 'danger');
    }
    t.onclick = () => goToPage(i, d);
    d.thumbIo.observe(t);
  });
}
async function renderThumb(d, i) {
  if ($('sidebar').hidden || d.closed) return;
  const t = d.thumbs.children[i]; if (!t) return;
  const key = d.rot[i] + '|' + d.version;
  if (d.thumbState.get(i) === key || d.thumbState.get(i) === 'busy') return;
  d.thumbState.set(i, 'busy');
  try {
    const p = d.pages[i].proxy;
    const dpr = window.devicePixelRatio || 1;
    const v1 = p.getViewport({ scale: 1, rotation: d.rot[i] });
    const vp = p.getViewport({ scale: (108 * dpr) / v1.width, rotation: d.rot[i] });
    const c = document.createElement('canvas');
    c.width = Math.round(vp.width); c.height = Math.round(vp.height);
    await p.render({ canvas: c, viewport: vp }).promise;
    const ctx = c.getContext('2d');
    ctx.setTransform(...vp.transform);
    ctx.globalCompositeOperation = 'multiply';
    for (const a of annotsOf(i, d)) if (a.t === 'hl') paintHl(ctx, a); else if (a.t === 'mk') paintMk(ctx, a);
    ctx.globalCompositeOperation = 'source-over';
    for (const a of annotsOf(i, d)) if (a.t === 'ink') paintInk(ctx, a);
    const box = t.querySelector('.thumb-box');
    box.style.aspectRatio = vp.width + ' / ' + vp.height;
    box.querySelector('canvas').replaceWith(c);
    d.thumbState.set(i, key);
  } catch { d.thumbState.delete(i); }
}
function scheduleThumbRefresh(d = D) {
  clearTimeout(d.thumbTm);
  d.thumbTm = setTimeout(() => {
    if ($('sidebar').hidden || D !== d) return;
    const sb = $('sidebar');
    [...d.thumbs.children].forEach((t, i) => {
      if (t.offsetTop + t.offsetHeight > sb.scrollTop - 200 && t.offsetTop < sb.scrollTop + sb.clientHeight + 200) renderThumb(d, i);
    });
  }, 700);
}

// ---------- Wörter & Zeichen ----------
// Wort: [x0,y0,x1,y1,zeile,text,(zeichengrenzen)]
// Die Texterkennung fasst bei Doppelseiten/Spalten manchmal Zeilen beider Seiten zusammen.
// Deshalb werden Zeilen hier in "Segmente" zerlegt: große Lücken oder Höhensprünge beginnen ein neues Segment.
// Markierungen folgen außerdem der lokalen Zeilenhöhe (Fenster aus Nachbarwörtern), damit sie auch bei
// schiefen oder gewölbten Buchseiten genau auf der Zeile liegen.
const segCache = new WeakMap();
function wordsOf(i, d = D) { return d.ocr[i] && d.ocr[i].words && d.ocr[i].words.length ? d.ocr[i].words : null; }
function segsOf(words) {
  let S = segCache.get(words);
  if (S) return S;
  const n = words.length;
  // 1. Schreibrichtung der Seite (Mehrheit der erkannten Zeilen)
  const lines = new Map();
  for (const w of words) {
    const l = lines.get(w[4]);
    if (!l) lines.set(w[4], { r: [w[0], w[1], w[2], w[3]], first: w, last: w, n: 1 });
    else { const r = l.r; r[0] = Math.min(r[0], w[0]); r[1] = Math.min(r[1], w[1]); r[2] = Math.max(r[2], w[2]); r[3] = Math.max(r[3], w[3]); l.last = w; l.n++; }
  }
  let hv = 0, sv = 0;
  for (const l of lines.values()) {
    if (l.n < 2) continue;
    const hz = l.r[2] - l.r[0] >= l.r[3] - l.r[1];
    hv += hz ? l.n : -l.n;
    const a = hz ? (l.first[0] + l.first[2]) / 2 : (l.first[1] + l.first[3]) / 2;
    const b = hz ? (l.last[0] + l.last[2]) / 2 : (l.last[1] + l.last[3]) / 2;
    sv += (b >= a ? 1 : -1) * l.n;
  }
  const horiz = hv >= 0, sign = sv >= 0 ? 1 : -1;
  // Lese-Koordinaten: a = entlang der Zeile, c = nach unten
  const A = new Float64Array(n * 2), C = new Float64Array(n * 2), H = new Float64Array(n);
  for (let k = 0; k < n; k++) {
    const w = words[k];
    let a0, a1, c0, c1;
    if (horiz) { a0 = sign * w[0]; a1 = sign * w[2]; c0 = -sign * w[1]; c1 = -sign * w[3]; }
    else { a0 = sign * w[1]; a1 = sign * w[3]; c0 = sign * w[0]; c1 = sign * w[2]; }
    A[2 * k] = Math.min(a0, a1); A[2 * k + 1] = Math.max(a0, a1);
    C[2 * k] = Math.min(c0, c1); C[2 * k + 1] = Math.max(c0, c1);
    H[k] = C[2 * k + 1] - C[2 * k];
  }
  const med = (arr) => { if (!arr.length) return 0; const s = arr.slice().sort((x, y) => x - y); return s[s.length >> 1]; };
  const medH = med(Array.from(H).filter((h) => h > 0)) || 10;
  // Grundlinie & x-Höhe je Wort (aus der Pixelmessung, sonst geschätzt)
  const BASE = new Float64Array(n), XH = new Float64Array(n);
  for (let k = 0; k < n; k++) {
    const w = words[k];
    let bf = 0.79, xf = 0.33;
    if (typeof w[7] === 'string' && w[7].length === 4) { bf = parseInt(w[7].substr(0, 2), 10) / 99; xf = parseInt(w[7].substr(2, 2), 10) / 99; }
    BASE[k] = C[2 * k] + bf * H[k];
    XH[k] = (bf - xf) * H[k];
  }
  // Störungen (Flecken/Striche ohne Buchstaben) ignorieren
  const ok = (k) => {
    const t = words[k][5];
    if (/[\p{L}\p{N}]/u.test(t)) return H[k] > medH * 0.25;
    return t.length >= 1 && H[k] < medH * 2 && A[2 * k + 1] - A[2 * k] < medH * 3 && /^[-–—.,;:!?"'„“‚‘()»«…/&§%+*=]+$/.test(t);
  };
  // 2. Zeilen = erkannte Zeilen in Erkennungsreihenfolge; nur bei großen Sprüngen zusätzlich trennen
  const segs = [];
  const segOf = new Int32Array(n).fill(-1);
  let cur = null, prevK = -1;
  for (let k = 0; k < n; k++) {
    if (!ok(k)) continue;
    let split = !cur || words[k][4] !== cur.line;
    if (!split) {
      const gap = A[2 * k] - A[2 * prevK + 1];
      const hRef = Math.max(medH, Math.min(H[k], H[prevK]));
      if (gap > 7 * hRef || gap < -1.2 * hRef || Math.abs(BASE[k] - BASE[prevK]) > 0.9 * hRef) split = true;
    }
    if (split) { cur = { line: words[k][4], horiz, sign, words: [] }; segs.push(cur); }
    cur.words.push(k);
    prevK = k;
  }
  // einzelne, weit abstehende Zeichen am Zeilenrand (Striche, Flecken) entfernen
  const lone = (k) => [...words[k][5]].length === 1 && !/[0-9]/.test(words[k][5]);
  for (const g of segs) {
    g.words.sort((p, q) => A[2 * p] - A[2 * q]);
    while (g.words.length > 1 && lone(g.words[g.words.length - 1]) && A[2 * g.words[g.words.length - 1]] - A[2 * g.words[g.words.length - 2] + 1] > 1.3 * medH) g.words.pop();
    while (g.words.length > 1 && lone(g.words[0]) && A[2 * g.words[1]] - A[2 * g.words[0] + 1] > 1.3 * medH) g.words.shift();
    if (g.words.length === 1 && /^[Il|!i[\]1]$/.test(words[g.words[0]][5])) g.words = [];
  }
  for (let i = segs.length - 1; i >= 0; i--) if (!segs[i].words.length) segs.splice(i, 1);
  // 3. Zeilengeometrie: geglättete Grundlinie (folgt schiefen und gewölbten Zeilen) + x-Höhe
  for (const g of segs) {
    const ws = g.words;
    g.a0 = A[2 * ws[0]]; g.a1 = A[2 * ws[ws.length - 1] + 1];
    for (const k of ws) { g.a0 = Math.min(g.a0, A[2 * k]); g.a1 = Math.max(g.a1, A[2 * k + 1]); }
    const xs = ws.map((k) => XH[k]).filter((v) => v > medH * 0.2);
    g.xh = med(xs) || medH * 0.45;
    const pa = ws.map((k) => (A[2 * k] + A[2 * k + 1]) / 2);
    const pbRaw = ws.map((k) => BASE[k]);
    const pb = pa.map((a, i) => {
      // lokale, robuste Gerade durch die Nachbarwörter
      const from = Math.max(0, i - 4), to = Math.min(pa.length - 1, i + 4);
      let idx = [];
      for (let j = from; j <= to; j++) idx.push(j);
      const fit = (ids) => {
        if (ids.length < 3) return { m: med(ids.map((j) => pbRaw[j])), s: 0, a: a };
        let sa = 0, sb = 0, saa = 0, sab = 0;
        for (const j of ids) { sa += pa[j]; sb += pbRaw[j]; saa += pa[j] * pa[j]; sab += pa[j] * pbRaw[j]; }
        const nn = ids.length, den = nn * saa - sa * sa;
        const s = Math.abs(den) < 1e-9 ? 0 : Math.max(-0.12, Math.min(0.12, (nn * sab - sa * sb) / den));
        return { m: (sb - s * sa) / nn + s * a, s, a };
      };
      let f = fit(idx);
      const resid = (j) => Math.abs(pbRaw[j] - (f.m + f.s * (pa[j] - a)));
      const keep = idx.filter((j) => resid(j) < g.xh * 0.35);
      if (keep.length >= 2 && keep.length < idx.length) f = fit(keep);
      return f.m;
    });
    g.pa = pa; g.pb = pb;
    // Höhe direkt an den Wörtern dieser Zeile messen (passt sich an Fußnoten, Überschriften usw. an)
    const pct = (arr, q) => { const t = arr.filter((v) => v > 0).sort((x, y) => x - y); return t.length ? t[Math.min(t.length - 1, Math.floor(t.length * q))] : 0; };
    const ups = ws.map((k, j) => pb[j] - C[2 * k]);
    const downs = ws.map((k, j) => C[2 * k + 1] - pb[j]);
    g.up = Math.max(pct(ups, 0.6), g.xh * 1.15) * 1.06;
    g.down = Math.max(pct(downs, 0.75), g.xh * 0.3) * 1.08;
    // Ausreißer (z. B. Wortkasten über zwei Zeilen) begrenzen
    g.up = Math.min(g.up, g.xh * 2.1); g.down = Math.min(g.down, g.xh * 0.9);
  }
  const baseAt = (g, a) => {
    const pa = g.pa, pb = g.pb, m = pa.length;
    if (m === 1) return pb[0];
    if (a <= pa[0]) { const s = Math.max(-0.12, Math.min(0.12, (pb[1] - pb[0]) / Math.max(1e-6, pa[1] - pa[0]))); return pb[0] + s * (a - pa[0]); }
    if (a >= pa[m - 1]) { const s = Math.max(-0.12, Math.min(0.12, (pb[m - 1] - pb[m - 2]) / Math.max(1e-6, pa[m - 1] - pa[m - 2]))); return pb[m - 1] + s * (a - pa[m - 1]); }
    let lo = 0, hi = m - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (pa[mid] <= a) lo = mid; else hi = mid; }
    const t = (a - pa[lo]) / Math.max(1e-6, pa[hi] - pa[lo]);
    return pb[lo] + (pb[hi] - pb[lo]) * t;
  };
  // 4. Nachbarzeilen (darüber/darunter) für die Begrenzung – alle in Frage kommenden, gewählt wird je Stelle
  for (const g of segs) {
    g.ups = []; g.downs = [];
    for (const o of segs) {
      if (o === g) continue;
      const ov = Math.min(g.a1, o.a1) - Math.max(g.a0, o.a0);
      if (ov <= 0) continue;
      const am = (Math.max(g.a0, o.a0) + Math.min(g.a1, o.a1)) / 2;
      const dc = baseAt(o, am) - baseAt(g, am);
      if (dc < -g.xh * 0.8 && dc > -g.xh * 8) g.ups.push(o);
      if (dc > g.xh * 0.8 && dc < g.xh * 8) g.downs.push(o);
    }
  }
  // 5. Lesereihenfolge = Reihenfolge der Erkennung (pro Seite/Spalte getrennt erkannt)
  segs.forEach((g, si) => { for (const k of g.words) segOf[k] = si; });
  const order = [];
  for (const g of segs) for (const k of g.words) order.push(k);
  const rank = new Int32Array(n).fill(-1);
  order.forEach((k, r) => (rank[k] = r));
  S = { segOf, segs, band: new Map(), order, rank, medH, A, C, horiz, sign, baseAt };
  segCache.set(words, S);
  return S;
}
// Markierungsband (quer, Lese-Koordinaten) einer Zeile an Stelle a:
// von knapp über den Großbuchstaben bis knapp unter die Unterlängen – aber nie in die Nachbarzeile.
function bandAt(S, g, a) {
  const b = S.baseAt(g, a);
  let top = b - g.up, bot = b + g.down;
  const o1 = nearAt(S, g, a, -1), o2 = nearAt(S, g, a, 1);
  if (o1) {
    const oBot = S.baseAt(o1, a) + o1.down;
    if (oBot > top) top = (top + oBot) / 2 + 0.3;
  }
  if (o2) {
    const oTop = S.baseAt(o2, a) - o2.up;
    if (oTop < bot) bot = (bot + oTop) / 2 - 0.3;
  }
  return [top, bot];
}
// nächste Zeile darüber (dir −1) bzw. darunter (+1), die an Stelle a tatsächlich Text hat
function nearAt(S, g, a, dir) {
  const list = dir < 0 ? g.ups : g.downs;
  if (!list || !list.length) return null;
  const b = S.baseAt(g, a), m = g.xh * 1.5;
  let best = null, bd = Infinity;
  for (const o of list) {
    if (a < o.a0 - m || a > o.a1 + m) continue;
    const dc = (S.baseAt(o, a) - b) * dir;
    if (dc > g.xh * 0.8 && dc < bd) { bd = dc; best = o; }
  }
  return best;
}
function toPage(S, a, c) {
  return S.horiz ? [S.sign * a, -S.sign * c] : [S.sign * c, S.sign * a];
}
// Band am Wort k in Seitenkoordinaten (für Trefferprüfung)
function bandOf(words, S, k) {
  let b = S.band.get(k);
  if (b) return b;
  const g = S.segs[S.segOf[k]];
  const [t, u] = bandAt(S, g, (S.A[2 * k] + S.A[2 * k + 1]) / 2);
  const r = S.horiz ? [-S.sign * u, -S.sign * t] : [S.sign * t, S.sign * u];
  b = [Math.min(r[0], r[1]), Math.max(r[0], r[1])];
  S.band.set(k, b);
  return b;
}
function rectDist(r, x, y) {
  const dx = Math.max(r[0] - x, 0, x - r[2]);
  const dy = Math.max(r[1] - y, 0, y - r[3]);
  return Math.hypot(dx, dy);
}
const charsOf = (w) => [...w[5]].length;
function boundaryFrac(w, c) {
  const n = charsOf(w);
  if (c <= 0) return 0;
  if (c >= n) return 1;
  if (typeof w[6] === 'string' && w[6].length === (n - 1) * 2) return parseInt(w[6].substr((c - 1) * 2, 2), 10) / 100;
  return c / n;
}
// Position (Wort + Zeichengrenze) am Punkt
function posAt(words, x, y, tol) {
  const S = segsOf(words);
  let best = -1, bd = Infinity;
  for (let k = 0; k < words.length; k++) {
    if (S.segOf[k] < 0) continue;
    const w = words[k];
    const b = bandOf(words, S, k);
    const r = S.horiz ? [w[0], b[0], w[2], b[1]] : [b[0], w[1], b[1], w[3]];
    const dd = rectDist(r, x, y);
    if (dd < bd) { bd = dd; best = k; }
  }
  if (bd > tol) return null;
  const w = words[best];
  const pa = S.horiz ? S.sign * x : S.sign * y;
  const A0 = S.A[2 * best], A1 = S.A[2 * best + 1];
  const f = Math.max(0, Math.min(1, (pa - A0) / Math.max(1e-6, A1 - A0)));
  const n = charsOf(w);
  let c = 0, cd = Infinity;
  for (let j = 0; j <= n; j++) { const dj = Math.abs(boundaryFrac(w, j) - f); if (dj < cd) { cd = dj; c = j; } }
  return { k: best, c };
}
function cmpPos(a, b, words) {
  if (a.k === b.k) return a.c - b.c;
  const R = segsOf(words).rank;
  return R[a.k] - R[b.k];
}
// Markierungsflächen von A bis B: je Zeile eine Folge kleiner Vierecke entlang der (evtl. gewölbten) Grundlinie
function rectsForRange(words, A, B) {
  const S = segsOf(words);
  const [s, e] = cmpPos(A, B, words) <= 0 ? [A, B] : [B, A];
  const r0 = S.rank[s.k], r1 = S.rank[e.k];
  if (r0 < 0 || r1 < 0) return [];
  const runs = [];
  let cur = null;
  for (let r = r0; r <= r1; r++) {
    const k = S.order[r];
    const w = words[k];
    const n = charsOf(w);
    const c0 = k === s.k ? s.c : 0, c1 = k === e.k ? e.c : n;
    if (c1 <= c0) continue;
    const si = S.segOf[k];
    const A0 = S.A[2 * k], A1 = S.A[2 * k + 1];
    const lo = A0 + (A1 - A0) * boundaryFrac(w, c0), hi = A0 + (A1 - A0) * boundaryFrac(w, c1);
    if (cur && cur.si === si && cur.full && lo - cur.hi < S.medH * 5) { cur.hi = Math.max(cur.hi, hi); cur.mids.push((A0 + A1) / 2); cur.full = c1 === n; continue; }
    cur = { si, lo, hi, full: c1 === n, mids: [(A0 + A1) / 2] };
    runs.push(cur);
  }
  const out = [];
  // Hochzahlen (Fußnoten) abdecken: wo ein markiertes Wort über das Band hinausragt, nach oben ergänzen
  for (let r = r0; r <= r1; r++) {
    const k = S.order[r];
    const g = S.segs[S.segOf[k]];
    if (!g) continue;
    const a0 = S.A[2 * k], a1 = S.A[2 * k + 1];
    const w = words[k], n = charsOf(w);
    const c0 = k === s.k ? s.c : 0, c1 = k === e.k ? e.c : n;
    if (c1 < n || c1 <= c0) continue; // nur wenn das Wortende (dort sitzt die Hochzahl) mitmarkiert ist
    const lo = a0 + (a1 - a0) * boundaryFrac(w, c0);
    const bandTop = Math.min(bandAt(S, g, lo)[0], bandAt(S, g, a1)[0]);
    let top = S.C[2 * k] - 1;
    const am = (lo + a1) / 2, oa = nearAt(S, g, am, -1);
    if (oa) { const oBot = S.baseAt(oa, am) + oa.down; top = Math.max(top, (oBot + bandTop) / 2); }
    if (top < bandTop - Math.max(1.2, 0.1 * (g.up + g.down))) {
      const p1 = toPage(S, lo, top), p2 = toPage(S, a1 + 0.4, bandTop + 0.5);
      out.push([Math.min(p1[0], p2[0]), Math.min(p1[1], p2[1]), Math.max(p1[0], p2[0]), Math.max(p1[1], p2[1])]);
    }
  }
  for (const run of runs) {
    if (run.hi - run.lo <= 0) continue;
    const g = S.segs[run.si];
    const xs = [run.lo, ...run.mids.filter((m) => m > run.lo + 0.5 && m < run.hi - 0.5), run.hi];
    const bands = xs.map((a) => bandAt(S, g, a));
    // überflüssige Stützstellen weglassen (gerade Abschnitte → ein Viereck)
    const keep = [0];
    for (let i = 1; i < xs.length - 1; i++) {
      const j = keep[keep.length - 1], k2 = i + 1;
      const t = (xs[i] - xs[j]) / Math.max(1e-6, xs[k2] - xs[j]);
      const ok = [0, 1].every((q) => Math.abs(bands[i][q] - (bands[j][q] + (bands[k2][q] - bands[j][q]) * t)) < 0.12);
      if (!ok) keep.push(i);
    }
    keep.push(xs.length - 1);
    for (let q = 0; q < keep.length - 1; q++) {
      const i = keep[q], j = keep[q + 1];
      const pts = [toPage(S, xs[i], bands[i][0]), toPage(S, xs[j], bands[j][0]), toPage(S, xs[j], bands[j][1]), toPage(S, xs[i], bands[i][1])];
      if (Math.abs(bands[i][0] - bands[j][0]) < 0.06 && Math.abs(bands[i][1] - bands[j][1]) < 0.06) {
        const px = pts.map((p) => p[0]), py = pts.map((p) => p[1]);
        out.push([Math.min(...px), Math.min(...py), Math.max(...px), Math.max(...py)]);
      } else out.push(pts.flat());
    }
  }
  return out;
}
const wholeWords = (words, a, b) => rectsForRange(words, { k: a, c: 0 }, { k: b, c: charsOf(words[b]) });
const orderOf = (words) => segsOf(words).order;

// Eingebetteter Text (digitale PDFs) als Wörter
async function nativeWords(d, i) {
  const tc = await d.pages[i].proxy.getTextContent();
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
      words.push([Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys), line, m[0], null, '7932']);
      chars += m[0].length;
    }
  }
  return { words, chars };
}

// ---------- Texterkennung im Hintergrund ----------
const OCR_VERSION = 6;
const needsOcr = (o) => !o || (o.src === 'ocr' && (o.v || 1) < OCR_VERSION && o.words && o.words.length > 0);
function nextOcrPage(d) {
  const n = d.pages.length;
  for (let k = 0; k < n; k++) {
    for (const i of [d.current + k, d.current - k]) if (i >= 0 && i < n && needsOcr(d.ocr[i]) && !(d.ocrBusy && d.ocrBusy.has(i))) return i;
  }
  return -1;
}
// Die Texterkennung weicht dir aus: während du zeichnest, markierst oder schreibst, pausiert sie kurz
let lastInput = 0;
['pointerdown', 'pointermove', 'keydown', 'wheel'].forEach((t) => window.addEventListener(t, (e) => { if (t !== 'pointermove' || e.buttons) lastInput = Date.now(); }, { passive: true, capture: true }));
async function waitForQuiet() {
  while (G.gesture || G.editing || Date.now() - lastInput < 600) await sleep(200);
}
async function startOcr(d) {
  if (d.ocrActive) return;
  d.ocrActive = true;
  d.ocrBusy = new Set();
  try {
    await Promise.all(Array.from({ length: POOL_SIZE }, () => ocrLoop(d)));
  } finally {
    d.ocrActive = false;
    if (D === d) $('ocrPill').hidden = true;
  }
}
async function ocrLoop(d) {
  let cur = -1;
  try {
    while (!d.closed) {
      if (cur >= 0) d.ocrBusy.delete(cur);
      await waitForQuiet();
      const i = nextOcrPage(d);
      if (i < 0) break;
      d.ocrBusy.add(i);
      cur = i;
      const pdf = d.pdf;
      try {
        const nat = await nativeWords(d, i);
        if (d.closed || d.pdf !== pdf) continue;
        // Eingescannte Seiten haben oft eine ungenaue Textebene vom Scanner → immer selbst erkennen
        const scan = nat.chars <= 40 || (await isScanned(d, i));
        if (d.closed || d.pdf !== pdf) continue;
        if (!scan) d.ocr[i] = { src: 'native', words: nat.words };
        else {
          if (D === d) { $('ocrPill').hidden = false; $('ocrText').textContent = `Texterkennung · ${d.pages.filter((_, j) => !needsOcr(d.ocr[j])).length} von ${d.pages.length} Seiten`; }
          let res = await ocrPage(d, i, d.rot[i]);
          let rot = d.rot[i];
          // Liegt die Seite quer oder auf dem Kopf? Dann andere Ausrichtungen probieren.
          if (res.words.score < Math.max(12, res.words.length * 0.3)) {
            for (const delta of [90, 270, 180]) {
              if (d.closed || d.pdf !== pdf) break;
              const r2 = (d.rot[i] + delta) % 360;
              const alt = await ocrPage(d, i, r2);
              if (alt.words.score > Math.max(12, res.words.score * 1.6)) { res = alt; rot = r2; }
              if (rot !== d.rot[i] && res.words.score > 40) break;
            }
          }
          if (d.closed || d.pdf !== pdf) continue;
          if (rot !== d.rot[i]) setPageRotation(d, i, rot, true);
          d.ocr[i] = { src: 'ocr', v: OCR_VERSION, rot, words: res.words };
          if (!d.readOnly) { d.version++; clearTimeout(d.saveTimer); d.saveTimer = setTimeout(() => saveNow(d), 6000); }
        }
        if (d.search.q) runSearch(d.search.q, true, d);
      } catch (e) {
        if (d.closed || d.pdf !== pdf) continue;
        console.warn('Texterkennung Seite', i + 1, e);
        d.ocr[i] = { src: 'err', words: [] };
        if (/fetch|load|network/i.test(String(e))) { toast('Texterkennung konnte nicht gestartet werden.'); break; }
      }
      await sleep(30);
    }
  } finally {
    if (cur >= 0) d.ocrBusy.delete(cur);
  }
}
// Ist die Seite ein Scan (ein Bild über fast die ganze Seite)?
const scanCache = new WeakMap();
async function isScanned(d, i) {
  const proxy = d.pages[i].proxy;
  if (scanCache.has(proxy)) return scanCache.get(proxy);
  let res = false;
  try {
    const ops = await proxy.getOperatorList();
    const O = pdfjs.OPS;
    const mul = (m, n) => [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3], m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
    let ctm = [1, 0, 0, 1, 0, 0];
    const stack = [];
    let maxArea = 0;
    const imgOps = new Set([O.paintImageXObject, O.paintInlineImageXObject, O.paintImageMaskXObject, O.paintJpegXObject].filter((v) => v !== undefined));
    for (let k = 0; k < ops.fnArray.length; k++) {
      const fn = ops.fnArray[k], args = ops.argsArray[k];
      if (fn === O.save) stack.push(ctm);
      else if (fn === O.restore) ctm = stack.pop() || ctm;
      else if (fn === O.transform) ctm = mul(ctm, args);
      else if (fn === O.paintFormXObjectBegin) { stack.push(ctm); if (args && Array.isArray(args[0]) && args[0].length === 6) ctm = mul(ctm, args[0]); }
      else if (fn === O.paintFormXObjectEnd) ctm = stack.pop() || ctm;
      else if (imgOps.has(fn)) maxArea = Math.max(maxArea, Math.abs(ctm[0] * ctm[3] - ctm[1] * ctm[2]));
    }
    const v = proxy.view;
    res = maxArea > 0.5 * Math.abs((v[2] - v[0]) * (v[3] - v[1]));
  } catch (e) { console.warn('Scan-Prüfung', e); }
  scanCache.set(proxy, res);
  return res;
}
function setPageRotation(d, i, rot, auto) {
  d.rot[i] = rot;
  const box = d.thumbs.children[i]?.querySelector('.thumb-box');
  if (box) { const vp = d.pages[i].proxy.getViewport({ scale: 1, rotation: rot }); box.style.aspectRatio = vp.width + ' / ' + vp.height; }
  d.thumbState.delete(i);
  if (D === d) { layout(d, true); redrawAll(d); }
  if (auto) {
    if (!d.readOnly) { d.version++; clearTimeout(d.saveTimer); d.saveTimer = setTimeout(() => saveNow(d), 4000); }
    if (D === d) toast(`Seite ${i + 1} lag quer und wurde automatisch gedreht.`, 3000);
  }
}
// Seite an den (evtl. schrägen) Lücken in Spalten/Seiten zerlegen, damit Zeilen nie über die Lücke hinweg erkannt werden
function splitColumns(c, gutters) {
  if (!gutters.length) return [];
  const W = c.width, H = c.height;
  const parts = [];
  const bounds = [null, ...gutters, null];
  for (let j = 0; j + 1 < bounds.length; j++) {
    const L = bounds[j], R = bounds[j + 1];
    // linke Grenze = rechte Kante der vorigen Lücke, rechte Grenze = linke Kante der nächsten
    const lx = (y) => (L ? gutterAt(L, y)[1] : 0), rx = (y) => (R ? gutterAt(R, y)[0] : W);
    const xa = Math.max(0, Math.floor(Math.min(lx(0), lx(H)))), xb = Math.min(W, Math.ceil(Math.max(rx(0), rx(H))));
    if (xb - xa < 10) continue;
    const straight = (!L || Math.abs(L[2]) < 1e-3) && (!R || Math.abs(R[2]) < 1e-3);
    if (straight) { parts.push({ rect: { left: xa, top: 0, width: xb - xa, height: H } }); continue; }
    const pc = document.createElement('canvas');
    pc.width = xb - xa; pc.height = H;
    const ctx = pc.getContext('2d');
    ctx.drawImage(c, xa, 0, xb - xa, H, 0, 0, xb - xa, H);
    ctx.fillStyle = '#fff';
    if (L) { ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(lx(0) - xa, 0); ctx.lineTo(lx(H) - xa, H); ctx.lineTo(0, H); ctx.fill(); }
    if (R) { ctx.beginPath(); ctx.moveTo(xb - xa, 0); ctx.lineTo(rx(0) - xa, 0); ctx.lineTo(rx(H) - xa, H); ctx.lineTo(xb - xa, H); ctx.fill(); }
    parts.push({ canvas: pc, dx: xa });
  }
  return parts;
}
async function ocrPage(d, i, rotation = d.rot[i]) {
  const p = d.pages[i].proxy;
  const v1 = p.getViewport({ scale: 1, rotation });
  const scale = Math.max(1.5, Math.min(4.5, 2600 / Math.max(v1.width, v1.height)));
  const vp = p.getViewport({ scale, rotation });
  const c = document.createElement('canvas');
  c.width = Math.round(vp.width); c.height = Math.round(vp.height);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
  await p.render({ canvas: c, viewport: vp }).promise;
  // Doppelseiten/Spalten getrennt erkennen, damit Zeilen nie über die Buchmitte laufen
  const img = grayOf(c);
  maskNoise(img, c);
  const gutters = findGutters(img);
  const parts = splitColumns(c, gutters);
  const words = await recognize(c, (px, py) => vp.convertToPdfPoint(px, py), { parts, img, gutters });
  c.width = 0; c.height = 0;
  return { words, split: gutters.length };
}

// ---------- Suche ----------
function norm(s) { return s.toLocaleLowerCase('de').normalize('NFC'); }
function runSearch(q, keep = false, d = D) {
  const prevHit = keep && d.search.hits[d.search.cur];
  d.search.q = q;
  const hits = [];
  const nq = norm(q.trim()).replace(/\s+/g, ' ');
  if (nq) {
    for (let i = 0; i < d.pages.length; i++) {
      const words = wordsOf(i, d);
      if (!words) continue;
      let text = '';
      const map = [];
      const ord = orderOf(words);
      const so = segsOf(words).segOf;
      for (let r = 0; r < ord.length; r++) {
        const k = ord[r];
        let t = norm(words[k][5]);
        const nk = ord[r + 1];
        let sep = ' ';
        if (t.endsWith('-') && nk !== undefined && so[nk] !== so[k] && t.length > 1) { t = t.slice(0, -1); sep = ''; }
        for (let c = 0; c < t.length; c++) map.push(k);
        text += t;
        if (sep) { text += sep; map.push(k); }
      }
      let from = 0, at;
      while ((at = text.indexOf(nq, from)) >= 0) {
        const a = map[at], b = map[at + nq.length - 1];
        hits.push({ i, a, b, rects: wholeWords(words, a, b) });
        from = at + 1;
      }
    }
  }
  d.search.hits = hits;
  if (prevHit) {
    const k = hits.findIndex((h) => h.i === prevHit.i && h.a === prevHit.a);
    d.search.cur = k >= 0 ? k : Math.min(d.search.cur, hits.length - 1);
  } else {
    d.search.cur = hits.length ? Math.max(0, hits.findIndex((h) => h.i >= d.current)) : -1;
  }
  if (D !== d) return;
  updateSearchCount();
  for (const i of d.visible) renderOverlay(i, d);
  if (!keep && d.search.cur >= 0) scrollToHit();
}
function updateSearchCount() {
  const d = D;
  const n = d.search.hits.length;
  const pending = d.pages.length - Object.keys(d.ocr).length;
  let t = d.search.q.trim() ? (n ? `${d.search.cur + 1} von ${n}` : 'Keine Treffer') : '';
  if (d.search.q.trim() && pending > 0) t += ' …';
  $('searchCount').textContent = t;
  $('searchCount').title = pending > 0 ? `Texterkennung läuft noch für ${pending} Seiten` : '';
}
function stepSearch(dir) {
  const d = D; const n = d.search.hits.length; if (!n) return;
  d.search.cur = (d.search.cur + dir + n) % n;
  updateSearchCount();
  scrollToHit();
  for (const i of d.visible) renderOverlay(i, d);
}
function scrollToHit() {
  const d = D;
  const h = d.search.hits[d.search.cur]; if (!h) return;
  const pe = d.pe[h.i];
  const hr = h.rects[0].length === 8 ? [Math.min(h.rects[0][0], h.rects[0][6]), Math.min(h.rects[0][1], h.rects[0][3]), Math.max(h.rects[0][2], h.rects[0][4]), Math.max(h.rects[0][5], h.rects[0][7])] : h.rects[0];
  const q = vpRect(pe.vp, hr);
  const v = $('viewer');
  v.scrollTop = pe.el.offsetTop + Math.min(q[1], q[3]) - v.clientHeight / 3;
  const x = pe.el.offsetLeft + Math.min(q[0], q[2]);
  if (x < v.scrollLeft || x > v.scrollLeft + v.clientWidth - 60) v.scrollLeft = x - 80;
  renderOverlay(h.i, d);
}
function openSearch() {
  if (!D) return;
  $('searchBar').hidden = false;
  $('btnSearch').classList.add('on');
  const inp = $('searchInput');
  inp.focus(); inp.select();
}
function closeSearch() {
  $('searchBar').hidden = true;
  $('btnSearch').classList.remove('on');
  $('searchInput').value = '';
  if (!D) return;
  D.search = { q: '', hits: [], cur: -1 };
  for (const i of D.visible) renderOverlay(i, D);
}

// ---------- Werkzeuge & Optionen ----------
function setTool(t) {
  if (G.editing) commitEdit();
  cfg.tool = t; saveCfg();
  if (D && t !== 'select' && D.sel) { const i = D.sel.i; D.sel = null; renderOverlay(i); }
  document.querySelectorAll('#tools button').forEach((b) => b.classList.toggle('active', b.dataset.tool === t));
  $('viewer').className = 'viewer tool-' + t;
  renderToolOptions();
  hideEraserCursor();
}
// kleine Strich-Vorschau je Stifttyp
const PEN_ICONS = {
  fountain: '<svg viewBox="0 0 28 14" class="pk"><path d="M2 10 C8 2, 12 2, 14 7 S 22 12, 26 4" stroke-width="2.2"/></svg>',
  ball: '<svg viewBox="0 0 28 14" class="pk"><path d="M2 10 C8 2, 12 2, 14 7 S 22 12, 26 4" stroke-width="1.4"/></svg>',
  brush: '<svg viewBox="0 0 28 14" class="pk"><path d="M2 11 C8 2, 12 2, 14 7 S 22 12, 26 3" stroke-width="3.6"/></svg>',
};
function updateToolDots() {
  const map = { pen: cfg.pen.color, marker: cfg.marker.color, text: cfg.text.color };
  document.querySelectorAll('#tools button').forEach((b) => {
    const dot = b.querySelector('.tool-dot');
    if (dot) dot.style.background = map[b.dataset.tool];
  });
}

function swatchRow(host, favs, current, onPick, withAdd = true) {
  const sw = el('div', 'swatches', host);
  for (const col of favs) {
    const b = el('button', 'swatch' + (current && col.toLowerCase() === current.toLowerCase() ? ' active' : ''), sw);
    b.style.background = col; b.title = col;
    b.onclick = () => onPick(col);
  }
  if (current && !favs.some((f) => f.toLowerCase() === current.toLowerCase())) {
    const b = el('button', 'swatch active', sw); b.style.background = current;
  }
  if (withAdd) {
    const add = el('button', 'swatch add', sw); add.title = 'Weitere Farben';
    add.onclick = (e) => openPalette(e.currentTarget);
  }
  return sw;
}

function fontControls(host, font, bold, onFont, onBold) {
  const fb = el('button', 'font-btn', host);
  const lbl = el('span', '', fb);
  lbl.textContent = (FONTS[font] || FONTS.sans).label;
  lbl.style.fontFamily = (FONTS[font] || FONTS.sans).css;
  lbl.style.fontWeight = bold ? 700 : 400;
  fb.insertAdjacentHTML('beforeend', '<svg><use href="#i-chev-down"/></svg>');
  fb.title = 'Schriftart';
  fb.onclick = () => openPopover(fb, (p) => {
    for (const [k, f] of Object.entries(FONTS)) {
      const it = el('button', 'menu-item' + (k === font ? ' checked' : ''), p);
      const s = el('span', '', it);
      s.textContent = f.label; s.style.fontFamily = f.css; s.style.fontSize = '16px'; s.style.fontWeight = bold ? 700 : 400;
      it.onclick = () => { closePopover(); onFont(k); };
    }
  });
  const bb = el('button', 'icon-btn sm bold-btn' + (bold ? ' on' : ''), host);
  bb.innerHTML = '<svg><use href="#i-bold"/></svg>';
  bb.title = 'Fett (Strg+B)';
  bb.onclick = () => onBold(!bold);
}

function renderToolOptions() {
  const d = D;
  const host = $('toolOptions');
  host.innerHTML = '';
  updateToolDots();
  if (!D) return;
  const t = cfg.tool;
  const sep = () => el('div', 'opt-sep', host);
  if (t === 'pen' || t === 'marker' || t === 'text') {
    const c = cfg[t];
    swatchRow(host, c.favs, c.color, pickColor);
    sep();
  }
  if (t === 'pen') {
    const seg = el('div', 'segmented small', host);
    for (const [k, label] of Object.entries(PEN_KINDS)) {
      const b = el('button', cfg.pen.kind === k ? 'active' : '', seg);
      b.innerHTML = PEN_ICONS[k];
      b.title = label;
      b.classList.add('pk-btn');
      b.onclick = () => { cfg.pen.kind = k; saveCfg(); renderToolOptions(); };
    }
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
    const c = cfg.text;
    fontControls(host, c.font, c.bold, (f) => setTextStyle({ font: f }), (b) => setTextStyle({ bold: b }));
    sep();
    const r = el('input', '', host);
    r.type = 'range'; r.min = 6; r.max = 48; r.step = 1; r.value = c.size;
    const val = el('span', 'opt-label', host); val.textContent = c.size + ' pt';
    r.oninput = () => { val.textContent = r.value + ' pt'; setTextStyle({ size: +r.value }, false); };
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
    const objs = selectedObjs();
    if (objs.length) {
      el('span', 'opt-label', host).textContent = objs.length === 1 ? '1 Objekt ausgewählt' : objs.length + ' Objekte ausgewählt';
      sep();
      const isMarker = objs.every((a) => a.t === 'hl' || a.t === 'mk');
      swatchRow(host, isMarker ? cfg.marker.favs : cfg.pen.favs, null, recolorSelection, false);
      const texts = objs.filter((a) => a.t === 'tx');
      if (texts.length === objs.length) {
        sep();
        fontControls(host, texts[0].font || 'sans', !!texts[0].bold, (f) => restyleSelection({ font: f }), (b) => restyleSelection({ bold: b }));
      }
      if (objs.length === 1 && objs[0].t === 'tx') {
        const ed = el('button', 'btn sm', host); ed.textContent = 'Text bearbeiten';
        ed.onclick = () => { const a = objs[0]; const si = d.sel.i; d.sel = null; renderOverlay(si); startEdit(si, a, false); };
      }
      sep();
      const del = el('button', 'icon-btn sm', host);
      del.innerHTML = '<svg><use href="#i-trash"/></svg>'; del.title = 'Löschen (Entf)';
      del.onclick = deleteSelection;
    } else {
      el('span', 'opt-label', host).textContent = 'Objekt anklicken zum Verschieben · Rahmen ziehen für mehrere · Doppelklick auf Text zum Bearbeiten';
    }
  }
}

function setTextStyle(patch, rerender = true) {
  Object.assign(cfg.text, patch); saveCfg();
  if (G.editing) {
    Object.assign(G.editing.a, patch);
    styleTbox(G.editing.el, G.editing.a, G.editing.i, G.editing.d);
    G.editing.el.focus();
  }
  if (rerender) renderToolOptions();
}

function pickColor(col) {
  if (cfg.tool === 'select') { recolorSelection(col); return; }
  const c = cfg[cfg.tool];
  c.color = col;
  saveCfg();
  if (G.editing && cfg.tool === 'text') { G.editing.a.color = col; G.editing.el.style.color = col; G.editing.el.focus(); }
  renderToolOptions();
}
function rememberColor(col) {
  const c = cfg[cfg.tool]; if (!c || !c.favs) { pickColor(col); return; }
  if (!c.favs.some((f) => f.toLowerCase() === col.toLowerCase())) c.favs = [col, ...c.favs].slice(0, 8);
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
  let y = r.bottom + 8;
  if (y + pr.height > window.innerHeight - 8) y = Math.max(8, r.top - pr.height - 8);
  p.style.left = x + 'px';
  p.style.top = y + 'px';
  setTimeout(() => document.addEventListener('pointerdown', closePopoverOutside, true), 0);
}
function closePopover() { $('popover').hidden = true; document.removeEventListener('pointerdown', closePopoverOutside, true); }
function closePopoverOutside(e) { if (!$('popover').contains(e.target)) closePopover(); }
function confirmPop(anchor, text, okLabel) {
  return new Promise((res) => {
    openPopover(anchor, (p) => {
      p.style.maxWidth = '300px';
      const t = el('div', '', p); t.textContent = text; t.style.cssText = 'padding:8px 10px 12px;line-height:1.4';
      const row = el('div', '', p); row.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;padding:0 6px 6px';
      const no = el('button', 'btn sm', row); no.textContent = 'Abbrechen'; no.onclick = () => { closePopover(); res(false); };
      const ok = el('button', 'btn danger sm', row); ok.textContent = okLabel; ok.onclick = () => { closePopover(); res(true); };
    });
  });
}

function openPalette(anchor) {
  const c = cfg[cfg.tool] && cfg[cfg.tool].favs ? cfg[cfg.tool] : cfg.pen;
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
    el('span', '', foot).style.flex = '1';
    const reset = el('button', 'btn ghost sm', foot); reset.textContent = 'Favoriten zurücksetzen';
    reset.onclick = () => { c.favs = DEFAULTS[cfg.tool]?.favs?.slice() || c.favs; saveCfg(); renderToolOptions(); closePopover(); };
  });
}

function templateRow(p, onPick) {
  const row = el('div', 'tpl-row', p);
  for (const [k, label] of Object.entries(TEMPLATES)) {
    const b = el('button', 'tpl', row);
    el('i', k, b);
    el('span', '', b).textContent = label;
    b.onclick = () => { closePopover(); onPick(k); };
  }
}
function openTemplatePicker(anchor, onPick, title) {
  openPopover(anchor, (p) => {
    el('div', 'menu-head', p).textContent = title;
    templateRow(p, onPick);
  });
}

function openPageMenu(anchor, page) {
  const d = D; if (!d || !d.pdf) return;
  const cur = page ?? d.current;
  openPopover(anchor, (p) => {
    const item = (icon, label, fn, cls = '') => {
      const b = el('button', 'menu-item ' + cls, p);
      b.innerHTML = `<svg><use href="#${icon}"/></svg>`;
      el('span', '', b).textContent = label;
      b.onclick = () => { closePopover(); fn(); };
    };
    el('div', 'menu-head', p).textContent = `Seite ${cur + 1}`;
    item('i-rotate', 'Nach rechts drehen', () => rotatePages([cur], 90));
    item('i-rotate-l', 'Nach links drehen', () => rotatePages([cur], -90));
    item('i-rotate', 'Alle Seiten nach rechts drehen', () => rotatePages(d.pages.map((_, i) => i), 90));
    if (!d.readOnly && d.file) {
      el('div', 'menu-sep', p);
      el('div', 'menu-head', p).textContent = `Neue Seite nach Seite ${cur + 1}`;
      templateRow(p, (t) => insertPage(d, cur + 1, t));
      el('div', 'menu-sep', p);
      item('i-trash', `Seite ${cur + 1} löschen`, async () => {
        const ok = await confirmPop(anchor, `Seite ${cur + 1} wirklich löschen? Das lässt sich nicht rückgängig machen.`, 'Löschen');
        if (ok) deletePage(d, cur);
      }, 'danger');
    }
  });
}

function openNewMenu(anchor) {
  openPopover(anchor, (p) => {
    const b = el('button', 'menu-item', p);
    b.innerHTML = '<svg><use href="#i-folder"/></svg>';
    el('span', '', b).textContent = 'PDF öffnen…';
    b.onclick = () => { closePopover(); openDialog(); };
    el('div', 'menu-sep', p);
    el('div', 'menu-head', p).textContent = 'Neues Notizbuch';
    templateRow(p, (t) => newNotebook(t));
  });
}

function rotatePages(list, deg) {
  const d = D;
  if (G.editing) commitEdit();
  pushUndo(snap());
  for (const i of list) {
    d.rot[i] = (d.rot[i] + deg + 360) % 360;
    if (d.ocr[i] && d.ocr[i].src === 'ocr' && d.ocr[i].words.length < 25 && d.ocr[i].rot !== undefined) delete d.ocr[i];
    if (d.ocr[i] && d.ocr[i].src === 'err') delete d.ocr[i];
    const box = d.thumbs.children[i]?.querySelector('.thumb-box');
    if (box) { const vp = d.pages[i].proxy.getViewport({ scale: 1, rotation: d.rot[i] }); box.style.aspectRatio = vp.width + ' / ' + vp.height; }
  }
  layout(d, true);
  redrawAll(d);
  changed(d);
  d.thumbState.clear();
  scheduleThumbRefresh(d);
  startOcr(d);
}

// ---------- Auswahl ----------
function selectedObjs() {
  const d = D;
  if (!d || !d.sel) return [];
  return annotsOf(d.sel.i).filter((a) => d.sel.ids.has(a.id));
}
function deleteSelection() {
  const d = D;
  if (!d.sel || !d.sel.ids.size) return;
  pushUndo(snap());
  const i = d.sel.i;
  d.annots[i] = annotsOf(i).filter((a) => !d.sel.ids.has(a.id));
  d.sel = null;
  drawAnnots(i); renderText(i); renderOverlay(i); renderToolOptions();
  changed(d);
}
function modifySelection(fn) {
  const d = D;
  if (!d.sel || !d.sel.ids.size) return;
  pushUndo(snap());
  const i = d.sel.i;
  d.annots[i] = annotsOf(i).map((a) => (d.sel.ids.has(a.id) ? fn(a) : a));
  drawAnnots(i); renderText(i); renderOverlay(i); renderToolOptions();
  changed(d);
}
const recolorSelection = (col) => modifySelection((a) => ({ ...a, color: col }));
const restyleSelection = (patch) => modifySelection((a) => (a.t === 'tx' ? { ...a, ...patch, bl: baselineRatio(patch.font || a.font || 'sans', patch.bold ?? a.bold), _bbox: undefined } : a));

// ---------- Textfelder ----------
function startEdit(i, a, isNew) {
  if (G.editing) commitEdit();
  const d = D;
  const pe = d.pe[i];
  const t = el('div', 'tbox editing', pe.txt);
  t.contentEditable = 'plaintext-only';
  t.spellcheck = true;
  t.textContent = a.text;
  G.editing = { d, i, id: a.id, a: { ...a }, orig: isNew ? null : a, el: t };
  styleTbox(t, G.editing.a, i, d);
  renderText(i, d);
  if (!isNew) {
    // Werkzeugleiste zeigt den Stil des bearbeiteten Textes
    Object.assign(cfg.text, { font: a.font || 'sans', bold: !!a.bold, size: a.size, color: a.color });
    if (cfg.tool !== 'text') { cfg.tool = 'text'; document.querySelectorAll('#tools button').forEach((b) => b.classList.toggle('active', b.dataset.tool === 'text')); $('viewer').className = 'viewer tool-text'; }
    renderToolOptions();
  }
  t.addEventListener('blur', () => setTimeout(() => {
    if (G.editing && G.editing.el === t && !$('toolOptions').contains(document.activeElement) && $('popover').hidden) commitEdit();
  }, 0));
  t.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); commitEdit(); return; }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'b') { e.preventDefault(); setTextStyle({ bold: !G.editing.a.bold }); }
    e.stopPropagation();
  });
  t.addEventListener('pointerdown', (e) => e.stopPropagation());
  requestAnimationFrame(() => {
    t.focus();
    const r = document.createRange(); r.selectNodeContents(t); r.collapse(false);
    const s = getSelection(); s.removeAllRanges(); s.addRange(r);
  });
}
function commitEdit() {
  const ed = G.editing; if (!ed) return;
  G.editing = null;
  const d = ed.d;
  const text = ed.el.innerText.replace(/\n+$/, '');
  ed.el.remove();
  if (d.closed) return;
  const before = snap(d);
  const list = annotsOf(ed.i, d).filter((a) => a.id !== ed.id);
  let changedNow = false;
  if (text.trim()) {
    const na = { ...ed.a, text, bl: baselineRatio(ed.a.font || 'sans', !!ed.a.bold), _bbox: undefined };
    const o = ed.orig;
    changedNow = !o || o.text !== text || o.color !== na.color || o.size !== na.size || o.font !== na.font || !!o.bold !== !!na.bold;
    const idx = o ? annotsOf(ed.i, d).indexOf(o) : -1;
    if (idx >= 0) list.splice(idx, 0, na); else list.push(na);
  } else changedNow = !!ed.orig;
  if (changedNow) { pushUndo(before, d); d.annots[ed.i] = list; changed(d); }
  renderText(ed.i, d); renderOverlay(ed.i, d);
}

// ---------- Eingabe ----------
const viewer = $('viewer');
const touches = new Map();
let spaceDown = false;

function pageFromEvent(e) {
  const p = e.target.closest && e.target.closest('.page');
  if (!p || !D || p.parentNode !== D.host) return null;
  return +p.dataset.i;
}
function pdfPoint(i, e) {
  const pe = D.pe[i];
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
viewer.addEventListener('contextmenu', (e) => { if (G.gesture) e.preventDefault(); });

function onDown(e) {
  const d = D;
  if (!d || !d.pdf) return;
  if (e.pointerType === 'touch') {
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (['pen', 'marker', 'eraser'].includes(cfg.tool)) {
      viewer.setPointerCapture(e.pointerId);
      if (touches.size === 2) {
        const [a, b] = [...touches.values()];
        G.pinch = { dist: Math.hypot(a.x - b.x, a.y - b.y), z: d.zoom };
      }
    }
    return;
  }
  if (e.button === 1 || (e.button === 0 && spaceDown)) {
    e.preventDefault();
    G.pan = { x: e.clientX, y: e.clientY, sl: viewer.scrollLeft, st: viewer.scrollTop };
    viewer.classList.add('panning');
    viewer.setPointerCapture(e.pointerId);
    return;
  }
  const penEraser = e.pointerType === 'pen' && (e.button === 5 || (e.buttons & 32));
  if (e.button !== 0 && !penEraser) return;
  const i = pageFromEvent(e);
  if (G.editing) {
    const wasPage = G.editing.i;
    commitEdit();
    if (cfg.tool === 'text') { e.preventDefault(); return; }
    if (i == null) renderOverlay(wasPage);
  }
  if (i == null) {
    if (d.sel) { const si = d.sel.i; d.sel = null; renderOverlay(si); renderToolOptions(); }
    return;
  }
  if (!d.pe[i].vp) return;
  const tool = penEraser ? 'eraser' : cfg.tool;
  const p = pdfPoint(i, e);
  const g = { d, i, tool, id: e.pointerId, type: e.pointerType, start: p, last: p, before: snap(), changed: false, spath: 0 };
  G.gesture = g;

  if (tool === 'pen' || tool === 'marker') {
    e.preventDefault();
    viewer.setPointerCapture(e.pointerId);
    if (tool === 'marker' && cfg.marker.snap) {
      const words = wordsOf(i);
      const sc = d.pe[i].vp.scale;
      if (words) {
        const pos = posAt(words, p.x, p.y, 6 / sc);
        if (pos) { g.snap = { words, a: pos, b: pos }; drawLive(); return; }
      } else if (!d.ocr[i]) {
        toast('Texterkennung für diese Seite läuft noch – Markierung ist vorerst frei.', 2200);
      }
    }
    const pr = e.pointerType === 'pen';
    g.obj = tool === 'pen'
      ? { id: uid(), t: 'ink', k: cfg.pen.kind, color: cfg.pen.color, w: cfg.pen.w, pr, pts: [[p.x, p.y, pr ? e.pressure || 0.5 : 0.5]] }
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
    const sc = d.pe[i].vp.scale;
    const hitTx = [...annotsOf(i)].reverse().find((a) => a.t === 'tx' && hit(a, p.x, p.y, 3 / sc));
    if (hitTx) {
      viewer.setPointerCapture(e.pointerId);
      g.tool = 'select';
      g.textTap = hitTx;
      d.sel = { i, ids: new Set([hitTx.id]) };
      g.move = { orig: annotsOf(i).slice() };
      renderOverlay(i);
      return;
    } else {
      const c = cfg.text;
      const a = { id: uid(), t: 'tx', x: p.x, y: p.y, rot: d.rot[i], size: c.size, color: c.color, font: c.font, bold: c.bold, text: '' };
      const th = (a.rot * Math.PI) / 180;
      const off = a.size * 0.62;
      a.x -= Math.sin(th) * off; a.y += Math.cos(th) * off;
      startEdit(i, a, true);
    }
    G.gesture = null;
  } else if (tool === 'select') {
    e.preventDefault();
    viewer.setPointerCapture(e.pointerId);
    const sc = d.pe[i].vp.scale;
    const list = annotsOf(i);
    const target = [...list].reverse().find((a) => hit(a, p.x, p.y, 5 / sc));
    if (e.detail === 2 && target && target.t === 'tx') { G.gesture = null; startEdit(i, target, false); return; }
    if (target) {
      if (!d.sel || d.sel.i !== i || !d.sel.ids.has(target.id)) {
        if (d.sel && d.sel.i !== i) { const si = d.sel.i; d.sel = null; renderOverlay(si); }
        d.sel = { i, ids: new Set([target.id]) };
      }
      g.move = { orig: list.slice() };
    } else {
      if (d.sel && d.sel.i !== i) { const si = d.sel.i; d.sel = null; renderOverlay(si); }
      d.sel = null;
      g.marquee = [p.x, p.y, p.x, p.y];
    }
    renderOverlay(i);
    renderToolOptions();
  }
}

function onMove(e) {
  const d = D; if (!d) return;
  if (e.pointerType === 'touch') {
    const t = touches.get(e.pointerId);
    if (!t || !['pen', 'marker', 'eraser'].includes(cfg.tool)) return;
    const nx = e.clientX, ny = e.clientY;
    if (touches.size >= 2 && G.pinch) {
      touches.set(e.pointerId, { x: nx, y: ny });
      const [a, b] = [...touches.values()];
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      setZoom(G.pinch.z * (dist / G.pinch.dist), { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
    } else {
      viewer.scrollLeft -= nx - t.x; viewer.scrollTop -= ny - t.y;
      touches.set(e.pointerId, { x: nx, y: ny });
    }
    return;
  }
  if (G.pan) {
    viewer.scrollLeft = G.pan.sl - (e.clientX - G.pan.x);
    viewer.scrollTop = G.pan.st - (e.clientY - G.pan.y);
    return;
  }
  const g = G.gesture;
  if (cfg.tool === 'eraser' || (g && g.tool === 'eraser')) showEraserCursor(e);
  if (!g || g.id !== e.pointerId || g.d !== d) return;
  const events = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
  if (g.tool === 'pen' || g.tool === 'marker') {
    if (g.snap) {
      const p = pdfPoint(g.i, e);
      const pos = posAt(g.snap.words, p.x, p.y, Infinity);
      if (pos && cmpPos(pos, g.snap.b, g.snap.words) !== 0) { g.snap.b = pos; g.snap.moved = true; drawLive(); }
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
      d.annots[g.i] = g.move.orig.map((a) => (d.sel.ids.has(a.id) ? translate(a, dx, dy) : a));
      drawAnnots(g.i); renderText(g.i); renderOverlay(g.i);
    } else if (g.marquee) {
      g.marquee[2] = p.x; g.marquee[3] = p.y;
      renderOverlay(g.i);
    }
  }
}

function onUp(e) {
  if (e.pointerType === 'touch') { touches.delete(e.pointerId); if (touches.size < 2) G.pinch = null; return; }
  if (G.pan) { G.pan = null; viewer.classList.remove('panning'); return; }
  const g = G.gesture;
  if (!g || g.id !== e.pointerId) return;
  clearTimeout(g.holdTimer);
  G.gesture = null;
  const d = g.d, i = g.i;
  if (d !== D) return;
  if (g.tool === 'pen' || g.tool === 'marker') {
    clearLive(i);
    let obj;
    if (g.snap) {
      let { a, b } = g.snap;
      if (cmpPos(a, b, g.snap.words) === 0) { a = { k: a.k, c: 0 }; b = { k: a.k, c: charsOf(g.snap.words[a.k]) }; } // Antippen = ganzes Wort
      obj = { id: uid(), t: 'hl', color: cfg.marker.color, rects: rectsForRange(g.snap.words, a, b) };
      if (!obj.rects.length) obj = null;
    } else {
      obj = g.obj;
      if (obj.pts.length === 1) { const q = obj.pts[0].slice(); q[0] += 0.01; obj.pts.push(q); }
    }
    if (obj) {
      pushUndo(g.before);
      d.annots[i] = [...annotsOf(i), obj];
      drawAnnots(i);
      changed(d);
    }
  } else if (g.tool === 'eraser') {
    if (g.changed) { pushUndo(g.before); changed(d); }
  } else if (g.tool === 'select') {
    if (g.textTap && !g.changed) {
      d.sel = null; renderOverlay(i);
      const cur = annotsOf(i).find((a) => a.id === g.textTap.id);
      if (cur) startEdit(i, cur, false);
      return;
    }
    if (g.textTap) d.sel = null;
    if (g.move && g.changed) { pushUndo(g.before); changed(d); }
    if (g.marquee) {
      const m = g.marquee;
      const r = [Math.min(m[0], m[2]), Math.min(m[1], m[3]), Math.max(m[0], m[2]), Math.max(m[1], m[3])];
      const ids = new Set();
      for (const a of annotsOf(i)) {
        const b = bbox(a);
        if (b[0] < r[2] && b[2] > r[0] && b[1] < r[3] && b[3] > r[1]) ids.add(a.id);
      }
      d.sel = ids.size ? { i, ids } : null;
    }
    renderOverlay(i);
    renderToolOptions();
  }
}
function onCancel(e) {
  if (e.pointerType === 'touch') { touches.delete(e.pointerId); G.pinch = null; return; }
  if (G.pan) { G.pan = null; viewer.classList.remove('panning'); }
  const g = G.gesture;
  if (g && g.id === e.pointerId) {
    clearTimeout(g.holdTimer);
    G.gesture = null;
    if (g.d === D) clearLive(g.i);
    if (g.changed) { pushUndo(g.before, g.d); changed(g.d); }
  }
}

// Gerade Linie: am Ende kurz stillhalten
function armHold(g, p) {
  clearTimeout(g.holdTimer);
  g.holdAt = p;
  g.holdTimer = setTimeout(() => {
    if (G.gesture !== g || g.straight || g.spath < 18) return;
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
  const pe = g.d.pe[g.i];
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
  const g = G.gesture; if (!g || g.d !== D) return;
  const pe = g.d.pe[g.i];
  pe.cLive.classList.toggle('multiply', g.tool === 'marker');
  const ctx = prepCanvas(pe.cLive, pe);
  if (g.snap) {
    let { a, b } = g.snap;
    if (cmpPos(a, b, g.snap.words) === 0) { a = { k: a.k, c: 0 }; b = { k: a.k, c: charsOf(g.snap.words[a.k]) }; }
    paintHl(ctx, { color: cfg.marker.color, rects: rectsForRange(g.snap.words, a, b) });
  } else if (g.obj.t === 'ink') paintInk(ctx, { ...g.obj });
  else paintMk(ctx, g.obj);
}
function clearLive(i) {
  const c = D?.pe[i]?.cLive; if (!c) return;
  c.width = 0; c.height = 0;
}

// Radierer
function eraseAt(g, p) {
  const d = g.d, i = g.i;
  const r = cfg.eraser.r;
  const list = annotsOf(i, d);
  let out = null;
  for (let k = 0; k < list.length; k++) {
    const a = list[k];
    if (a.t === 'tx') { if (out) out.push(a); continue; }
    if (cfg.eraser.mode === 'stroke') {
      if (hit(a, p.x, p.y, r)) { out = out || list.slice(0, k); continue; }
    } else {
      const rep = erasePartial(a, p.x, p.y, r);
      if (rep) { out = out || list.slice(0, k); out.push(...rep); continue; }
    }
    if (out) out.push(a);
  }
  if (out) {
    d.annots[i] = out;
    g.changed = true;
    drawAnnots(i, d);
  }
}
let eraserDot = null;
function showEraserCursor(e) {
  const i = pageFromEvent(e);
  if (i == null || !D.pe[i].vp) { hideEraserCursor(); return; }
  if (!eraserDot) eraserDot = el('div', 'eraser-cursor');
  const pe = D.pe[i];
  if (eraserDot.parentNode !== pe.el) pe.el.appendChild(eraserDot);
  const r = pe.el.getBoundingClientRect();
  const dd = cfg.eraser.r * 2 * pe.vp.scale;
  eraserDot.style.width = eraserDot.style.height = dd + 'px';
  eraserDot.style.left = e.clientX - r.left + 'px';
  eraserDot.style.top = e.clientY - r.top + 'px';
  eraserDot.hidden = false;
}
function hideEraserCursor() { if (eraserDot) eraserDot.hidden = true; }

viewer.addEventListener('wheel', (e) => {
  if (!e.ctrlKey && !e.metaKey) return;
  e.preventDefault();
  if (D) setZoom(D.zoom * Math.exp(-e.deltaY * 0.0025), { x: e.clientX, y: e.clientY });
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
  const mod = e.ctrlKey || e.metaKey;
  const key = e.key.toLowerCase();
  if (e.key === ' ' && !typing) { spaceDown = true; if (D) e.preventDefault(); }
  if (mod && key === 'o') { e.preventDefault(); openDialog(); return; }
  if (mod && e.key === 'Tab' && docs.length) {
    e.preventDefault();
    const idx = docs.indexOf(D);
    const next = docs[(idx + (e.shiftKey ? -1 : 1) + docs.length) % docs.length];
    activate(next); return;
  }
  if (!D || !D.pdf) return;
  if (mod && key === 'w') { e.preventDefault(); closeTab(D); return; }
  if (mod && key === 'f') { e.preventDefault(); openSearch(); return; }
  if (mod && key === 's') { e.preventDefault(); if (D.handle) { D.savedVersion = -1; saveNow(D); } else saveAs(D); return; }
  if (typing) return;
  if (mod && key === 'z' && !e.shiftKey) { e.preventDefault(); undo(); return; }
  if (mod && (key === 'y' || (key === 'z' && e.shiftKey))) { e.preventDefault(); redo(); return; }
  if (mod && (e.key === '+' || e.key === '=')) { e.preventDefault(); setZoom(D.zoom * 1.2); return; }
  if (mod && e.key === '-') { e.preventDefault(); setZoom(D.zoom / 1.2); return; }
  if (mod && e.key === '0') { e.preventDefault(); fitWidth(); return; }
  if (mod) return;
  const map = { v: 'select', p: 'pen', m: 'marker', h: 'marker', e: 'eraser', t: 'text' };
  if (map[key]) { setTool(map[key]); return; }
  if ((e.key === 'Delete' || e.key === 'Backspace') && D.sel) { e.preventDefault(); deleteSelection(); return; }
  if (e.key === 'Escape') {
    if (!$('searchBar').hidden) closeSearch();
    if (D.sel) { const i = D.sel.i; D.sel = null; renderOverlay(i); renderToolOptions(); }
  }
  if (e.key === 'PageDown') { e.preventDefault(); goToPage(D.current + 1); }
  if (e.key === 'PageUp') { e.preventDefault(); goToPage(D.current - 1); }
});
document.addEventListener('keyup', (e) => { if (e.key === ' ') spaceDown = false; });

// ---------- Oberfläche verdrahten ----------
document.querySelectorAll('#tools button').forEach((b) => (b.onclick = () => setTool(b.dataset.tool)));
$('btnUndo').onclick = undo;
$('btnRedo').onclick = redo;
$('btnPage').onclick = (e) => openPageMenu(e.currentTarget);
const pointAnchor = (x, y) => ({ getBoundingClientRect: () => new DOMRect(x, y, 0, 0) });
// Rechtsklick auf eine Seite → Seitenmenü (drehen, einfügen, löschen)
viewer.addEventListener('contextmenu', (e) => {
  if (G.gesture || G.editing) return;
  const i = pageFromEvent(e);
  if (i == null) return;
  e.preventDefault();
  openPageMenu(pointAnchor(e.clientX, e.clientY), i);
});
$('thumbs').addEventListener('contextmenu', (e) => {
  const t = e.target.closest('.thumb');
  if (!t || !D) return;
  e.preventDefault();
  openPageMenu(pointAnchor(e.clientX, e.clientY), +t.dataset.i);
});
$('btnSearch').onclick = () => ($('searchBar').hidden ? openSearch() : closeSearch());
$('btnTheme').onclick = (e) => openThemePicker(e.currentTarget);
$('btnThemeHome').onclick = (e) => openThemePicker(e.currentTarget);
$('btnZoomIn').onclick = () => D && setZoom(D.zoom * 1.2);
$('btnZoomOut').onclick = () => D && setZoom(D.zoom / 1.2);
$('zoomVal').onclick = () => fitWidth();
$('btnLibrary').onclick = () => activate(null);
$('btnNewTab').onclick = (e) => openNewMenu(e.currentTarget);
$('btnNewNotebook').onclick = (e) => openTemplatePicker(e.currentTarget, (t) => newNotebook(t), 'Papier wählen');
$('btnSidebar').onclick = () => {
  const sb = $('sidebar');
  sb.hidden = !sb.hidden;
  $('btnSidebar').classList.toggle('on', !sb.hidden);
  localStorage.setItem('skriptor.sidebar', sb.hidden ? '0' : '1');
  if (D && !sb.hidden) { D.thumbState.clear(); scheduleThumbRefresh(D); updateCurrent(D); }
  if (D) { layout(D, true); redrawAll(D); }
};
if (localStorage.getItem('skriptor.sidebar') === '1') { $('sidebar').hidden = false; $('btnSidebar').classList.add('on'); }
$('saveState').onclick = () => { if (D && !D.handle && !D.readOnly && D.pdf) saveAs(D); };
$('btnGrant').onclick = async () => {
  const d = D;
  if (!d || !d.handle) return;
  const p = await d.handle.requestPermission({ mode: 'readwrite' });
  $('permBanner').hidden = p === 'granted';
  if (p === 'granted') { if (d.version === d.savedVersion) d.savedVersion = -1; saveNow(d); }
};
let searchTm = 0;
$('searchInput').addEventListener('input', (e) => { clearTimeout(searchTm); searchTm = setTimeout(() => runSearch(e.target.value), 180); });
$('searchInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); if (D.search.q !== e.target.value) runSearch(e.target.value); else stepSearch(e.shiftKey ? -1 : 1); }
  if (e.key === 'Escape') { closeSearch(); viewer.focus(); }
});
$('searchNext').onclick = () => stepSearch(1);
$('searchPrev').onclick = () => stepSearch(-1);
$('searchClose').onclick = closeSearch;
$('pageInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { const n = parseInt(e.target.value, 10); if (n && D) goToPage(n - 1); e.target.blur(); }
});
$('pageInput').addEventListener('focus', (e) => e.target.select());
$('pageInput').addEventListener('blur', (e) => { if (D) e.target.value = D.current + 1; });
$('btnHelp').onclick = () => $('helpDlg').showModal();
window.addEventListener('resize', () => { if (D && D.pdf) { layout(D, true); redrawAll(D); } });

async function openDialog() {
  if (window.showOpenFilePicker) {
    try {
      const hs = await window.showOpenFilePicker({ multiple: true, types: [{ description: 'PDF-Dokumente', accept: { 'application/pdf': ['.pdf'] } }] });
      for (const h of hs) await openHandle(h, { askPermission: true });
    } catch (e) { if (e.name !== 'AbortError') toast(e.message); }
  } else $('fileInput').click();
}
$('btnOpen').onclick = openDialog;
$('fileInput').onchange = async (e) => {
  const f = e.target.files[0]; if (!f) return;
  await openBytes(new Uint8Array(await f.arrayBuffer()), f.name, null);
  e.target.value = '';
};

// Ziehen & Ablegen (mehrere Dateien → mehrere Tabs)
let dragDepth = 0;
document.addEventListener('dragenter', (e) => { if (e.dataTransfer?.types?.includes('Files')) { dragDepth++; document.body.classList.add('dragging'); } });
document.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('dragging'); } });
document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0; document.body.classList.remove('dragging');
  const items = [...(e.dataTransfer.items || [])].filter((it) => it.kind === 'file');
  const jobs = items.map((it) => ({ hp: it.getAsFileSystemHandle ? it.getAsFileSystemHandle() : null, file: it.getAsFile() }));
  (async () => {
    for (const j of jobs) {
      const h = j.hp ? await j.hp.catch(() => null) : null;
      if (h && h.kind === 'file') await openHandle(h, { askPermission: true });
      else if (j.file) await openBytes(new Uint8Array(await j.file.arrayBuffer()), j.file.name, null);
    }
  })();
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
    else th.innerHTML = '<svg style="width:40px;height:40px;color:#999"><use href="#i-doc"/></svg>';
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

// Aus dem Explorer geöffnet (Dateihandler) → jede Datei als Tab
let launchedWithFiles = false;
if ('launchQueue' in window) {
  window.launchQueue.setConsumer(async (params) => {
    if (params.files && params.files.length) {
      launchedWithFiles = true;
      for (const f of params.files) await openHandle(f);
    }
  });
}

window.addEventListener('beforeunload', (e) => {
  const dirty = docs.some((d) => d.pdf && d.version !== d.savedVersion && d.handle && !d.readOnly);
  if (dirty) { docs.forEach((d) => saveNow(d)); e.preventDefault(); e.returnValue = ''; }
});
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') docs.forEach((d) => saveNow(d)); });

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  const hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then((reg) => {
    reg.update().catch(() => {});
    setInterval(() => reg.update().catch(() => {}), 30 * 60 * 1000);
  }).catch((e) => console.warn('SW', e));
  // Neue Version installiert → neu laden, sobald nichts Ungespeichertes offen ist
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController) return;
    const reloadWhenSafe = async () => {
      const busy = docs.some((d) => d.pdf && d.version !== d.savedVersion && d.handle && !d.readOnly);
      if (busy || G.gesture || G.editing) { await Promise.all(docs.map((d) => saveNow(d))); setTimeout(reloadWhenSafe, 1500); return; }
      location.reload();
    };
    toast('Neue Version von Skriptor wird geladen…', 2000);
    setTimeout(reloadWhenSafe, 800);
  });
}

// Tabs vom letzten Mal wiederherstellen
async function restoreTabs() {
  const keys = await store.getKV('tabs', []);
  if (!keys || !keys.length) return;
  const recent = await store.listRecent();
  for (const k of keys) {
    const r = recent.find((x) => x.key === k);
    if (!r || !r.handle || (await findOpen(r.handle))) continue;
    const d = makeDoc(r.name, r.handle);
    d.recentKey = r.key;
    d.dormant = true;
    docs.push(d);
  }
  renderTabs();
  // Wenn Chrome die Erlaubnis behalten hat, gleich öffnen
  for (const d of docs.filter((x) => x.dormant)) {
    const p = await d.handle.queryPermission({ mode: 'readwrite' }).catch(() => 'prompt');
    if (p === 'granted' && !launchedWithFiles && !D) await activate(d);
  }
}

applyTheme();
setTool(cfg.tool);
updateUndoButtons();
showHome();
setTimeout(restoreTabs, 50);

// Für Tests
window.__skriptor = { segsOf, rectsForRange, posAt, wordsOf, ocrPage, isScanned, get D() { return D; }, docs, openBytes, setTool, runSearch, saveNow, cfg, insertPage, deletePage, newNotebook, activate, closeTab, PdfFile };
