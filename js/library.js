/** Offline library: source audio blobs in IndexedDB, lightweight metadata in localStorage. */
const DB_NAME = 'pocket-remix-studio';
const DB_VERSION = 1;
const STORE = 'audio';
const META_KEY = 'prs_offline_library_v1';

function openDb() {
  return new Promise((resolve, reject) => {
    if (!('indexedDB' in window)) { reject(new Error('IndexedDB is not available in this browser.')); return; }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Could not open offline storage.'));
  });
}

async function withStore(mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    let result;
    let finished = false;
    const tx = db.transaction(STORE, mode);
    const timer = setTimeout(() => {
      if (finished) return;
      finished = true;
      try { tx.abort(); } catch (_) { /* ignore */ }
      try { db.close(); } catch (_) { /* ignore */ }
      reject(new Error('Offline storage timed out. Close other tabs using the app and try again.'));
    }, 4500);
    const finish = (fn, value) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      try { db.close(); } catch (_) { /* ignore */ }
      fn(value);
    };
    tx.oncomplete = () => finish(resolve, result);
    tx.onerror = () => finish(reject, tx.error || new Error('Offline storage error.'));
    tx.onabort = () => finish(reject, tx.error || new Error('Offline storage was aborted.'));
    try {
      const store = tx.objectStore(STORE);
      const req = fn(store);
      if (req && typeof req === 'object' && 'onsuccess' in req) {
        req.onsuccess = () => { result = req.result; };
        req.onerror = () => finish(reject, req.error || new Error('Offline storage request failed.'));
      }
    } catch (err) {
      finish(reject, err);
    }
  });
}

export function loadLibraryMeta() {
  try {
    const raw = localStorage.getItem(META_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr.filter((t) => t && t.id && t.name) : [];
  } catch (_) { return []; }
}

function saveLibraryMeta(items) {
  try { localStorage.setItem(META_KEY, JSON.stringify(items)); } catch (_) { /* storage full/blocked */ }
}

export function titleFromFilename(name) {
  return String(name || 'Untitled')
    .replace(/\.[a-z0-9]{2,5}$/i, '')
    .replace(/[_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 90) || 'Untitled';
}

export function makeOfflineTrackId(hash, size) {
  const h = String(hash || 'nohash').slice(0, 24);
  return `local:${h}:${Number(size) || 0}`;
}

export async function addOfflineTrack(meta, source) {
  // Store an ArrayBuffer, not a Blob. WebKit's IndexedDB Blob storage can abort
  // under memory pressure / after a picker closes ("Attempt to delete range
  // from database without an in-progress transaction"). ArrayBuffers are fast,
  // reliable and reconstructed into a typed Blob when loading.
  let buffer;
  let sourceType = meta.type || '';
  if (source instanceof ArrayBuffer) {
    buffer = source;
  } else if (ArrayBuffer.isView(source)) {
    buffer = source.buffer.slice(source.byteOffset, source.byteOffset + source.byteLength);
  } else if (source && typeof source.arrayBuffer === 'function') {
    buffer = await source.arrayBuffer();
    sourceType = meta.type ?? source.type ?? '';
  } else {
    throw new Error('No audio data was available for offline storage.');
  }
  const record = {
    id: meta.id,
    name: meta.name,
    size: meta.size ?? buffer.byteLength,
    type: sourceType,
    hash: meta.hash ?? '',
    addedAt: meta.addedAt ?? Date.now(),
    duration: meta.duration ?? null,
    bpm: meta.bpm ?? null,
    sourceType: meta.sourceType ?? null,
    sourceLabel: meta.sourceLabel ?? 'Imported file'
  };
  let saved = false;
  let lastError = null;
  for (let attempt = 0; attempt < 3 && !saved; attempt++) {
    try {
      await withStore('readwrite', (store) => store.put({ buffer, type: record.type }, record.id));
      saved = true;
    } catch (err) {
      lastError = err;
      // WebKit can transiently abort an IndexedDB transaction while a recently
      // finished OfflineAudioContext is being torn down. A short retry is safe:
      // put is idempotent for the same content hash.
      if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 140 * (attempt + 1)));
    }
  }
  if (!saved) throw lastError || new Error('Could not write the audio to offline storage.');
  const items = loadLibraryMeta().filter((t) => t.id !== record.id);
  items.unshift(record);
  saveLibraryMeta(items);
  return record;
}

export async function getOfflineTrackBlob(id) {
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const stored = await withStore('readonly', (store) => store.get(id));
      if (!stored) return undefined;
      if (typeof Blob !== 'undefined' && stored instanceof Blob) return stored;
      if (stored instanceof ArrayBuffer) return new Blob([stored], { type: 'application/octet-stream' });
      if (stored && stored.buffer) {
        let buf = stored.buffer;
        if (ArrayBuffer.isView(buf)) buf = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
        return new Blob([buf], { type: stored.type || '' });
      }
      return undefined;
    } catch (err) {
      lastError = err;
      // Retry a transient WebKit transaction abort, but not a genuinely missing key.
      if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 120 * (attempt + 1)));
    }
  }
  throw lastError || new Error('Could not read the audio from offline storage.');
}

export async function deleteOfflineTrack(id) {
  await withStore('readwrite', (store) => store.delete(id));
  const items = loadLibraryMeta().filter((t) => t.id !== id);
  saveLibraryMeta(items);
  return items;
}

export async function clearOfflineLibrary() {
  await withStore('readwrite', (store) => store.clear());
  saveLibraryMeta([]);
}

export function updateOfflineTrackMeta(id, patch) {
  const items = loadLibraryMeta();
  const i = items.findIndex((t) => t.id === id);
  if (i < 0) return null;
  items[i] = { ...items[i], ...patch };
  saveLibraryMeta(items);
  return items[i];
}

export function removeOfflineMeta(id) {
  const items = loadLibraryMeta().filter((t) => t.id !== id);
  saveLibraryMeta(items);
  return items;
}

export async function estimateStorage() {
  if (!navigator.storage?.estimate) return null;
  try {
    const est = await navigator.storage.estimate();
    return { usage: est.usage || 0, quota: est.quota || 0 };
  } catch (_) { return null; }
}

/** Ask the browser to make storage persistent where supported. */
export async function requestPersistentStorage() {
  if (!navigator.storage?.persist) return false;
  try { return await navigator.storage.persist(); } catch (_) { return false; }
}
