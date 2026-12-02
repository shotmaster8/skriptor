// Kleine IndexedDB-Ablage für zuletzt geöffnete Dateien (inkl. Dateizugriff) und Einstellungen.
const DB = 'skriptor';
let dbp = null;

function db() {
  if (!dbp) {
    dbp = new Promise((res, rej) => {
      const r = indexedDB.open(DB, 1);
      r.onupgradeneeded = () => {
        const d = r.result;
        d.createObjectStore('recent', { keyPath: 'key' });
        d.createObjectStore('kv');
      };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
  }
  return dbp;
}

async function tx(store, mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const t = d.transaction(store, mode);
    const s = t.objectStore(store);
    let out;
    Promise.resolve(fn(s)).then((v) => { out = v; });
    t.oncomplete = () => res(out);
    t.onerror = () => rej(t.error);
  });
}

const req = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

export async function listRecent() {
  try {
    const all = await tx('recent', 'readonly', (s) => req(s.getAll()));
    return (all || []).sort((a, b) => b.time - a.time);
  } catch { return []; }
}

export async function addRecent(entry) {
  try {
    const all = await listRecent();
    // Gleiche Datei (gleicher Zugriff) ersetzen
    for (const e of all) {
      if (e.handle && entry.handle && (await e.handle.isSameEntry(entry.handle).catch(() => false))) {
        entry.key = e.key;
        entry.thumb = entry.thumb || e.thumb;
      }
    }
    entry.key = entry.key || Date.now() + Math.random().toString(36).slice(2);
    await tx('recent', 'readwrite', (s) => s.put(entry));
    const rest = (await listRecent()).slice(24);
    for (const e of rest) await removeRecent(e.key);
    return entry.key;
  } catch (e) { console.warn(e); }
}

export async function updateRecent(key, patch) {
  try {
    await tx('recent', 'readwrite', async (s) => {
      const e = await req(s.get(key));
      if (e) s.put({ ...e, ...patch });
    });
  } catch {}
}

export async function removeRecent(key) {
  try { await tx('recent', 'readwrite', (s) => s.delete(key)); } catch {}
}

export async function getKV(k, def) {
  try { const v = await tx('kv', 'readonly', (s) => req(s.get(k))); return v === undefined ? def : v; } catch { return def; }
}
export async function setKV(k, v) {
  try { await tx('kv', 'readwrite', (s) => s.put(v, k)); } catch {}
}
