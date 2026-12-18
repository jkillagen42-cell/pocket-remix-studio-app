/** Client for the optional local Demucs server. All calls are direct LAN/tunnel requests. */
import { STEM_KEYS } from './audio-engine.js';

export function normalizeServerUrl(input) {
  let raw = String(input || '').trim();
  if (!raw) return '';
  if (!/^https?:\/\//i.test(raw)) raw = `http://${raw}`;
  let url;
  try { url = new URL(raw); } catch (_) { throw new Error('Enter a valid server URL, for example https://pocket-remix.tailnet.ts.net'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('The server URL must start with http:// or https://.');
  url.hash = '';
  url.search = '';
  let path = url.pathname.replace(/\/+$/, '');
  if (path.endsWith('/api')) path = path.slice(0, -4);
  url.pathname = path || '';
  return url.toString().replace(/\/$/, '');
}

function friendlyFetchError(err, baseUrl) {
  const pageHttps = location.protocol === 'https:';
  const serverHttp = /^http:\/\//i.test(baseUrl || '');
  if (pageHttps && serverHttp) {
    return new Error('Mixed content: this page is HTTPS but the server URL is HTTP, so Safari blocks it. Use the server’s HTTPS address (Tailscale/Cloudflare Tunnel) or open the PWA directly from the server.');
  }
  if (err?.name === 'AbortError') return new Error('The local server did not respond in time. Check that it is running and on the same network.');
  return new Error('Could not reach the local server. Check the URL, that it is running, and that this iPhone is on the same network/HTTPS tunnel. A free tunnel such as Tailscale or Cloudflare is required when this PWA is served over HTTPS.');
}

async function fetchJson(url, options = {}, timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      ...options,
      signal: options.signal || controller.signal,
      cache: 'no-store',
      headers: { ...(options.headers || {}) }
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (_) { data = null; }
    if (!res.ok) {
      const detail = data?.detail || data?.message || (text && text.slice(0, 180)) || res.statusText;
      throw new Error(`Server error ${res.status}: ${detail}`);
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

export async function checkHealth(baseUrl, timeoutMs = 5500) {
  const base = normalizeServerUrl(baseUrl);
  try {
    const data = await fetchJson(`${base}/api/health`, { method: 'GET' }, timeoutMs);
    return data || {};
  } catch (err) {
    throw friendlyFetchError(err, base);
  }
}

export function normalizeServerCacheItem(raw) {
  const item = raw && typeof raw === 'object' ? raw : {};
  const stemBytes = {};
  if (item.stem_bytes && typeof item.stem_bytes === 'object') {
    for (const key of STEM_KEYS) {
      const n = Number(item.stem_bytes[key]);
      if (Number.isFinite(n) && n > 0) stemBytes[key] = Math.round(n);
    }
  }
  const cacheBytes = Number(item.cache_bytes);
  const sourceSize = Number(item.source_size_bytes);
  const hash = String(item.hash || '').trim();
  const hashPrefix = String(item.hash_prefix || hash.slice(0, 20) || String(item.id || '').split('-')[0]).trim();
  const libraryPath = String(item.library_path || '');
  return {
    id: String(item.id || ''),
    name: String(item.name || 'Cached track'),
    hash,
    hashPrefix,
    model: String(item.model || ''),
    device: String(item.device || ''),
    createdAt: Number(item.created_at) || 0,
    updatedAt: Number(item.updated_at) || 0,
    sourceSizeBytes: Number.isFinite(sourceSize) && sourceSize > 0 ? Math.round(sourceSize) : 0,
    cacheBytes: Number.isFinite(cacheBytes) && cacheBytes > 0 ? Math.round(cacheBytes) : 0,
    stemBytes,
    libraryPath,
    serverPath: libraryPath
  };
}

export async function fetchServerCache(baseUrl) {
  const base = normalizeServerUrl(baseUrl);
  try {
    const data = await fetchJson(`${base}/api/cache`, { method: 'GET' }, 10000);
    const items = Array.isArray(data?.items)
      ? data.items.map(normalizeServerCacheItem).filter((entry) => entry.id)
      : [];
    const total = Number(data?.total_bytes);
    return {
      items,
      count: items.length,
      totalBytes: Number.isFinite(total) && total >= 0
        ? Math.round(total)
        : items.reduce((sum, entry) => sum + entry.cacheBytes, 0),
      cacheDir: String(data?.cache_dir || '')
    };
  } catch (err) {
    throw friendlyFetchError(err, base);
  }
}

export async function deleteServerCacheEntry(baseUrl, id) {
  const base = normalizeServerUrl(baseUrl);
  const clean = String(id || '').trim();
  if (!clean) throw new Error('Missing cache entry id.');
  try {
    const data = await fetchJson(`${base}/api/cache/${encodeURIComponent(clean)}`, { method: 'DELETE' }, 20000);
    return {
      ok: Boolean(data?.ok),
      id: String(data?.id || clean),
      freedBytes: Math.max(0, Math.round(Number(data?.freed_bytes) || 0))
    };
  } catch (err) {
    if (err instanceof TypeError || /Load failed|Network request failed/i.test(String(err?.message))) throw friendlyFetchError(err, base);
    throw err;
  }
}

export async function clearServerCache(baseUrl) {
  const base = normalizeServerUrl(baseUrl);
  try {
    const data = await fetchJson(`${base}/api/cache`, { method: 'DELETE' }, 60000);
    return {
      ok: Boolean(data?.ok),
      removed: Math.max(0, Math.round(Number(data?.removed) || 0)),
      freedBytes: Math.max(0, Math.round(Number(data?.freed_bytes) || 0))
    };
  } catch (err) {
    if (err instanceof TypeError || /Load failed|Network request failed/i.test(String(err?.message))) throw friendlyFetchError(err, base);
    throw err;
  }
}

export async function fetchServerLibrary(baseUrl) {
  const base = normalizeServerUrl(baseUrl);
  try {
    const data = await fetchJson(`${base}/api/library`, { method: 'GET' }, 8000);
    return Array.isArray(data?.items) ? data.items : [];
  } catch (err) {
    throw friendlyFetchError(err, base);
  }
}

export async function fetchLibraryTrackBlob(baseUrl, path) {
  const base = normalizeServerUrl(baseUrl);
  const url = `${base}/api/library/track?path=${encodeURIComponent(path)}`;
  let res;
  try { res = await fetch(url, { cache: 'no-store' }); }
  catch (err) { throw friendlyFetchError(err, base); }
  if (!res.ok) {
    let detail = res.statusText;
    try { const j = await res.json(); detail = j.detail || detail; } catch (_) { /* ignore */ }
    throw new Error(`Server could not send that track (${res.status}): ${detail}`);
  }
  return res.blob();
}

function parseJobResponse(data, base) {
  if (!data || typeof data !== 'object') throw new Error('The server sent an unexpected response.');
  const id = data.id || data.job_id;
  if (!id) throw new Error('The server did not return a job id.');
  const job = { ...data, id };
  job.stems = job.stems && typeof job.stems === 'object' ? job.stems : {};
  for (const key of STEM_KEYS) {
    if (!job.stems[key]) job.stems[key] = `/api/jobs/${encodeURIComponent(id)}/stems/${key}.wav`;
  }
  job._base = base;
  return job;
}

export async function submitFileForSeparation(baseUrl, blob, filename, opts = {}) {
  const base = normalizeServerUrl(baseUrl);
  const form = new FormData();
  form.append('file', blob, filename || 'music.mp3');
  if (opts.name) form.append('name', opts.name);
  try {
    const data = await fetchJson(`${base}/api/separate`, { method: 'POST', body: form }, 120000);
    return parseJobResponse(data, base);
  } catch (err) {
    if (err instanceof TypeError || /Load failed|Network request failed/i.test(String(err?.message))) throw friendlyFetchError(err, base);
    throw err;
  }
}

export async function submitLibraryPathForSeparation(baseUrl, path) {
  const base = normalizeServerUrl(baseUrl);
  try {
    const data = await fetchJson(`${base}/api/separate-library`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path })
    }, 20000);
    return parseJobResponse(data, base);
  } catch (err) {
    if (err instanceof TypeError || /Load failed|Network request failed/i.test(String(err?.message))) throw friendlyFetchError(err, base);
    throw err;
  }
}

export async function getJob(baseUrl, id) {
  const base = normalizeServerUrl(baseUrl || '');
  try {
    const data = await fetchJson(`${base}/api/jobs/${encodeURIComponent(id)}`, { method: 'GET' }, 8000);
    return parseJobResponse(data, base);
  } catch (err) {
    if (err instanceof TypeError || /Load failed|Network request failed/i.test(String(err?.message))) throw friendlyFetchError(err, base);
    throw err;
  }
}

export async function pollJob(baseUrl, id, opts = {}) {
  const interval = Math.max(350, opts.intervalMs || 900);
  const timeoutMs = Math.max(interval * 4, opts.timeoutMs || 30 * 60 * 1000);
  const started = Date.now();
  let last = null;
  while (Date.now() - started < timeoutMs) {
    if (opts.signal?.aborted) throw new Error('Separation was cancelled.');
    last = await getJob(baseUrl, id);
    if (opts.onUpdate) { try { opts.onUpdate(last); } catch (_) { /* UI callback */ } }
    if (last.status === 'done' || last.status === 'error') return last;
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  throw new Error('The local server is still working. Check its console; the job remains cached on the PC.');
}

export function resolveStemUrl(baseUrl, job, stem) {
  const base = normalizeServerUrl(baseUrl || job?._base || '');
  const raw = job?.stems?.[stem] || `/api/jobs/${encodeURIComponent(job.id)}/stems/${stem}.wav`;
  if (/^https?:\/\//i.test(raw)) return raw;
  try { return new URL(raw, `${base}/`).toString(); }
  catch (_) { return `${base}${raw.startsWith('/') ? '' : '/'}${raw}`; }
}

export async function downloadStemArrayBuffer(baseUrl, job, stem) {
  const url = resolveStemUrl(baseUrl, job, stem);
  let res;
  try { res = await fetch(url, { cache: 'no-store' }); }
  catch (err) { throw friendlyFetchError(err, normalizeServerUrl(baseUrl || job?._base || '')); }
  if (!res.ok) throw new Error(`Could not download the ${stem} stem (${res.status}).`);
  return res.arrayBuffer();
}
