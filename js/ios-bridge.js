/**
 * Optional bridge to the native iOS WKWebView shell. In a normal browser/PWA
 * every function degrades cleanly; native surfaces (Core MIDI, Now Playing,
 * remote commands, named Files exports and the Share sheet) are used only when
 * the shell injects window.prsNative / window.prsNativeMidi at document start.
 */
function nativeHost() {
  if (typeof window === 'undefined') return null;
  const host = window.prsNative;
  return host && host.isNative ? host : null;
}

function nativeMidiHost() {
  if (typeof window === 'undefined') return null;
  const host = window.prsNativeMidi;
  return host && host.available && typeof host.list === 'function' ? host : null;
}

export function isIosNative() { return Boolean(nativeHost()); }

export function iosGetInfo() {
  const host = nativeHost();
  if (!host) {
    return { native: false, platform: typeof navigator !== 'undefined' ? (navigator.platform || 'browser') : 'browser', bridgeVersion: 0, appVersion: '' };
  }
  return {
    native: true,
    platform: 'ios',
    bridgeVersion: Number(host.bridgeVersion) || 1,
    appVersion: typeof host.appVersion === 'string' ? host.appVersion : ''
  };
}

export function iosOnRemoteCommand(handler) {
  const host = nativeHost();
  if (!host || typeof host.onRemoteCommand !== 'function' || typeof handler !== 'function') return () => {};
  try { return host.onRemoteCommand(handler) || (() => {}); } catch (_) { return () => {}; }
}

export function iosSetNowPlaying(info) {
  const host = nativeHost();
  if (!host || typeof host.setNowPlaying !== 'function') return;
  try { host.setNowPlaying(info || {}); } catch (_) { /* ignore */ }
}

export function iosBeginDownload(filename) {
  const host = nativeHost();
  if (!host || typeof host.beginDownload !== 'function') return;
  try { host.beginDownload(String(filename || 'pocket-remix-export')); } catch (_) { /* ignore */ }
}

export function iosCanShare() {
  const host = nativeHost();
  return Boolean(host && typeof host.shareFile === 'function');
}

const BASE64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function bytesToBase64(bytes) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
  if (typeof btoa === 'function') {
    try {
      let binary = '';
      const chunk = 0x2000;
      for (let i = 0; i < data.length; i += chunk) {
        binary += String.fromCharCode.apply(null, data.subarray(i, i + chunk));
      }
      return btoa(binary);
    } catch (_) { /* fall through to the manual encoder */ }
  }
  const parts = [];
  for (let i = 0; i < data.length; i += 3) {
    const b0 = data[i];
    const has1 = i + 1 < data.length;
    const has2 = i + 2 < data.length;
    const b1 = has1 ? data[i + 1] : 0;
    const b2 = has2 ? data[i + 2] : 0;
    parts.push(
      BASE64_CHARS[b0 >> 2] +
      BASE64_CHARS[((b0 & 3) << 4) | (b1 >> 4)] +
      (has1 ? BASE64_CHARS[((b1 & 15) << 2) | (b2 >> 6)] : '=') +
      (has2 ? BASE64_CHARS[b2 & 63] : '=')
    );
  }
  return parts.join('');
}

/** Send a Blob to the native shell so it opens the iOS system Share sheet. */
export async function iosShareBlob(blob, filename, opts = {}) {
  const host = nativeHost();
  if (!host || typeof host.shareFile !== 'function' || !blob) return false;
  let bytes;
  try {
    bytes = new Uint8Array(await blob.arrayBuffer());
  } catch (_) { return false; }
  if (!bytes.length) return false;
  const payload = {
    filename: String(filename || 'pocket-remix-share'),
    mime: String(opts.mime || blob.type || 'application/octet-stream'),
    data: bytesToBase64(bytes)
  };
  try { return host.shareFile(payload) !== false; } catch (_) { return false; }
}

export function hasNativeMidi() {
  return Boolean(nativeMidiHost());
}

function asUint8Array(data) {
  if (!data) return new Uint8Array(0);
  if (data instanceof Uint8Array) return data;
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (Array.isArray(data)) return new Uint8Array(data.map((b) => Number(b) & 0xff));
  if (typeof data === 'object' && typeof data.length === 'number') {
    return new Uint8Array(Array.from(data, (b) => Number(b) & 0xff));
  }
  return new Uint8Array(0);
}

/**
 * Split one Core MIDI packet's bytes into individual MIDI messages, keeping a
 * per-input buffer for messages split across packets and honoring running
 * status for channel messages. Real-time bytes are passed through alone.
 */
export function parseMidiPacket(bytes, state = { buf: [], running: 0 }) {
  const out = [];
  for (const b of asUint8Array(bytes)) state.buf.push(Number(b) & 0xff);
  let guard = 0;
  while (state.buf.length && guard++ < 4096) {
    const first = state.buf[0];
    if (first < 0x80) {
      const status = state.running;
      if (!status) { state.buf.shift(); continue; }
      const kind = status & 0xf0;
      const needed = kind === 0xc0 || kind === 0xd0 ? 1 : 2;
      if (state.buf.length < needed) break;
      out.push([status, ...state.buf.splice(0, needed)]);
      continue;
    }
    if (first >= 0xf0) {
      if (first >= 0xf8) { state.buf.shift(); out.push([first]); continue; }
      if (first === 0xf0) {
        const end = state.buf.indexOf(0xf7, 1);
        if (end < 0) break;
        out.push(state.buf.splice(0, end + 1));
        state.running = 0;
        continue;
      }
      const len = first === 0xf2 ? 3 : first === 0xf6 || first === 0xf4 || first === 0xf5 ? 1 : 2;
      if (state.buf.length < len) break;
      out.push(state.buf.splice(0, len));
      state.running = 0;
      continue;
    }
    const kind = first & 0xf0;
    const len = kind === 0xc0 || kind === 0xd0 ? 2 : 3;
    if (state.buf.length < len) break;
    state.running = first;
    out.push(state.buf.splice(0, len));
  }
  return out;
}

/**
 * Build a Web MIDI-like access object backed by the iOS Core MIDI bridge.
 * MidiController treats inputs/outputs exactly like Web MIDI ports.
 */
export async function createNativeMidiAccess() {
  const host = nativeMidiHost();
  if (!host) throw new Error('Native Core MIDI is not available.');
  const inputs = new Map();
  const outputs = new Map();
  const parserState = new Map();
  let refreshing = null;
  let disposed = false;

  const access = {
    inputs,
    outputs,
    onstatechange: null,
    backend: 'coremidi',
    supported: true,
    refresh: null
  };

  function updatePort(kind, raw, map) {
    const id = String(raw?.id || '');
    if (!id) return null;
    let port = map.get(id);
    if (!port) {
      port = {
        id,
        name: String(raw?.name || (kind === 'input' ? 'Core MIDI input' : 'Core MIDI output')),
        manufacturer: String(raw?.manufacturer || ''),
        state: raw?.state === 'disconnected' ? 'disconnected' : 'connected',
        connection: raw?.connection === 'closed' ? 'closed' : 'open',
        type: kind,
        version: '1'
      };
      if (kind === 'input') {
        port.onmidimessage = null;
        port.onstatechange = null;
      } else {
        port.send = (data) => {
          const bytes = Array.from(asUint8Array(data));
          if (!bytes.length) return;
          try { host.send(id, bytes); } catch (_) { /* ignore */ }
        };
        port.clear = () => {};
      }
      map.set(id, port);
    } else {
      port.name = String(raw?.name || port.name);
      port.manufacturer = String(raw?.manufacturer || port.manufacturer);
      port.state = raw?.state === 'disconnected' ? 'disconnected' : 'connected';
      port.connection = raw?.connection === 'closed' ? 'closed' : 'open';
    }
    return port;
  }

  async function refresh({ notify = false } = {}) {
    if (disposed) return;
    if (refreshing) return refreshing;
    refreshing = (async () => {
      const data = await host.list();
      const listIn = Array.isArray(data?.inputs) ? data.inputs : [];
      const listOut = Array.isArray(data?.outputs) ? data.outputs : [];
      const seenIn = new Set();
      const seenOut = new Set();
      for (const raw of listIn) {
        const port = updatePort('input', raw, inputs);
        if (port) seenIn.add(port.id);
      }
      for (const raw of listOut) {
        const port = updatePort('output', raw, outputs);
        if (port) seenOut.add(port.id);
      }
      for (const id of Array.from(inputs.keys())) if (!seenIn.has(id)) inputs.delete(id);
      for (const id of Array.from(outputs.keys())) if (!seenOut.has(id)) outputs.delete(id);
      if (notify && typeof access.onstatechange === 'function') {
        try { access.onstatechange(); } catch (err) { console.warn('Core MIDI state change', err); }
      }
    })();
    try { await refreshing; } finally { refreshing = null; }
  }
  access.refresh = (opts) => refresh(opts || {});

  host.onMessage = (inputId, bytes) => {
    if (disposed) return;
    const port = inputs.get(String(inputId || ''));
    if (!port || typeof port.onmidimessage !== 'function') return;
    const state = parserState.get(port.id) || { buf: [], running: 0 };
    parserState.set(port.id, state);
    for (const msg of parseMidiPacket(bytes, state)) {
      try {
        port.onmidimessage({
          data: new Uint8Array(msg),
          timeStamp: typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now()
        });
      } catch (err) { console.warn('Core MIDI message handler', err); }
    }
  };
  host.onStateChanged = () => {
    if (disposed) return;
    refresh({ notify: true }).catch((err) => console.warn('Core MIDI refresh failed', err));
  };

  await refresh();
  return access;
}
