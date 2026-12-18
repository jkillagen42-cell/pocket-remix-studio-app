/** Pocket Remix Studio — live audio input engine (prototype).
 *
 * Brings live audio into the existing AudioEngine master chain:
 * - iPhone/iPad microphone or USB interface via getUserMedia,
 * - a generated 220 Hz test signal (no microphone or PC needed),
 * - a 16-bit stereo PCM WebSocket stream from the optional local PC server.
 *
 * No cloud services, accounts or paid APIs are involved: audio stays on this
 * device or on your own network. See docs/LIVE_INPUT_RESEARCH.md for limits.
 */

export const LIVE_SAMPLE_RATE = 48000;
export const LIVE_CHANNELS = 2;
export const LIVE_STREAM_FORMAT = 's16le';
export const LIVE_STREAM_PATH = '/ws/live';

function isLocalHost(host) {
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
}

export function liveCapabilityNotes(env = globalThis) {
  const nav = env.navigator || {};
  const notes = [];
  const proto = env.location?.protocol || '';
  if (typeof nav.mediaDevices?.getUserMedia !== 'function') {
    notes.push('This browser exposes no getUserMedia: use the test tone or the PC server stream.');
  }
  if (proto && proto !== 'https:' && !isLocalHost(env.location?.hostname)) {
    notes.push('Open the PWA over HTTPS so microphone capture is allowed.');
  }
  const ua = String(nav.userAgent || '');
  if (/iPhone|iPad|iPod/.test(ua)) {
    notes.push('iOS Safari captures microphones and USB interfaces, not other apps’ audio.');
    if (nav.standalone) notes.push('Installed Home Screen mode needs iOS 14.5 or later for microphone capture.');
  }
  notes.push('Use headphones to avoid speaker feedback while monitoring a microphone.');
  notes.push('The PC server stream needs wss:// while this PWA is served over HTTPS (mixed content).');
  return notes;
}

export function liveCapabilities(env = globalThis) {
  const nav = env.navigator || {};
  const md = nav.mediaDevices || {};
  const proto = env.location?.protocol || '';
  return {
    secureContext: Boolean(env.isSecureContext) || proto === 'https:' || (proto === 'http:' && isLocalHost(env.location?.hostname)),
    getUserMedia: typeof md.getUserMedia === 'function',
    enumerateDevices: typeof md.enumerateDevices === 'function',
    audioWorklet: typeof env.AudioWorkletNode === 'function',
    webSocket: typeof env.WebSocket === 'function',
    serviceWorker: 'serviceWorker' in nav,
    iosStandalone: Boolean(nav.standalone),
    pageHttps: proto === 'https:',
    notes: liveCapabilityNotes(env)
  };
}

/**
 * Convert a local server URL (https://host) into a live WebSocket address.
 * HTTPS pages can only open wss:// sockets (mixed content blocks ws://).
 */
export function wsUrlForServer(serverUrl, { path = LIVE_STREAM_PATH, pageHttps = false } = {}) {
  const raw = String(serverUrl || '').trim();
  if (!raw) throw new Error('Add the local PC server URL first.');
  let url;
  try { url = new URL(raw); } catch (_) { throw new Error('Use a full server URL such as https://pocket-remix.example.ts.net.'); }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('The server URL must start with https:// or http://.');
  }
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = path;
  url.search = '';
  url.hash = '';
  if (pageHttps && url.protocol === 'ws:' && !isLocalHost(url.hostname)) {
    throw new Error('This HTTPS page cannot open ws:// (mixed content). Expose the PC server over https:// (for example a Cloudflare Tunnel) and use that address.');
  }
  return url.toString();
}

/** Convert a server URL into the HTTP(S) base used for API calls (no trailing slash). */
export function httpUrlForServer(serverUrl, { pageHttps = false } = {}) {
  const raw = String(serverUrl || '').trim();
  if (!raw) throw new Error('Add the local PC server URL first.');
  let url;
  try { url = new URL(raw); } catch (_) { throw new Error('Use a full server URL such as https://pocket-remix.example.ts.net.'); }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('The server URL must start with https:// or http://.');
  }
  if (pageHttps && url.protocol === 'http:' && !isLocalHost(url.hostname)) {
    throw new Error('This HTTPS page cannot call http:// (mixed content). Expose the PC server over https:// (for example a Cloudflare Tunnel) and use that address.');
  }
  return `${url.protocol}//${url.host}`;
}

/** Build the live WebSocket address with source, mode and chunk options. */
export function liveStreamUrl(serverUrl, {
  source = 'tone', mode = 'mix', pageHttps = false, segment = 7.8, overlap = 0.25, separator = ''
} = {}) {
  const url = new URL(wsUrlForServer(serverUrl, { pageHttps }));
  url.searchParams.set('source', String(source || 'tone'));
  url.searchParams.set('mode', mode === 'stems' ? 'stems' : 'mix');
  if (mode === 'stems') {
    url.searchParams.set('segment', String(segment || 7.8));
    url.searchParams.set('overlap', String(overlap ?? 0.25));
    if (separator) url.searchParams.set('separator', String(separator));
  }
  return url.toString();
}

/** Fetch the PC server's live source list (test tone, WASAPI loopback, PipeWire monitors). */
export async function fetchLiveSources(serverUrl, { fetchImpl = globalThis.fetch, pageHttps = false } = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('This browser has no fetch().');
  const base = httpUrlForServer(serverUrl, { pageHttps });
  const response = await fetchImpl(`${base}/api/live/sources`, { headers: { Accept: 'application/json' } });
  if (!response.ok) throw new Error(`The PC server returned HTTP ${response.status} for live sources.`);
  const body = await response.json();
  const sources = Array.isArray(body?.sources) ? body.sources.filter((item) => item && item.id) : [];
  return { sources, capabilities: body?.capabilities || {}, plan: body?.plan || null };
}

export function parseLiveHello(text) {
  let hello;
  try { hello = JSON.parse(String(text)); } catch (_) { throw new Error('The PC server did not send a JSON live hello.'); }
  if (!hello || hello.type !== 'hello') throw new Error('The first stream message was not a live hello.');
  const mode = hello.mode === 'stems' ? 'stems' : 'mix';
  const sampleRate = Number(hello.sampleRate ?? hello.sample_rate);
  if (!(sampleRate >= 8000 && sampleRate <= 192000)) throw new Error('Unsupported live stream sample rate.');
  const blockFrames = Number(hello.blockFrames ?? hello.block_frames);
  if (!(blockFrames >= 128 && blockFrames <= 60000)) throw new Error('Unsupported live stream block size.');
  const error = hello.error ? String(hello.error) : '';
  if (mode === 'stems') {
    const stems = Array.isArray(hello.stems) ? hello.stems.map(String) : [];
    const channels = Number(hello.stemChannels ?? hello.stem_channels ?? hello.channels);
    const totalChannels = Number(hello.totalChannels ?? hello.total_channels ?? channels * Math.max(1, stems.length));
    if (stems.length !== 4 || channels !== 2 || totalChannels !== 8) {
      throw new Error('A four-stem live stream needs vocals, drums, bass and other in stereo (8 channels).');
    }
    return {
      mode, stems, sampleRate, channels, totalChannels, blockFrames, error,
      format: String(hello.format || LIVE_STREAM_FORMAT),
      source: String(hello.source || 'live'),
      chunkSeconds: Number(hello.chunkSeconds ?? hello.chunk_seconds ?? 7.8) || 7.8,
      overlap: Number(hello.overlap ?? 0.25)
    };
  }
  const channels = Number(hello.channels);
  if (!(channels >= 1 && channels <= 2)) throw new Error('Only mono or stereo live streams are supported.');
  return {
    mode, stems: [], sampleRate, channels, totalChannels: channels, blockFrames, error,
    format: String(hello.format || LIVE_STREAM_FORMAT),
    source: String(hello.source || 'live')
  };
}

/** Decode interleaved little-endian signed 16-bit PCM into float channels. */
export function decodePcm16(input, channels = 1) {
  let buffer;
  if (input instanceof ArrayBuffer) buffer = input;
  else if (ArrayBuffer.isView(input)) buffer = input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength);
  else buffer = new ArrayBuffer(0);
  const ch = Math.max(1, Math.min(8, Math.trunc(Number(channels)) || 1));
  const frames = Math.floor(buffer.byteLength / (ch * 2));
  const out = [];
  for (let c = 0; c < ch; c++) out.push(new Float32Array(frames));
  const view = new DataView(buffer);
  let offset = 0;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < ch; c++) {
      out[c][i] = view.getInt16(offset, true) / 32768;
      offset += 2;
    }
  }
  return { frames, channels: out };
}

/**
 * Decide when the next live block should play. The AudioContext clock is the
 * only stable clock: schedule a tiny lead ahead, never let a backlog grow past
 * maxLead (drop stale blocks instead), and restart cleanly after an underrun.
 */
export function liveSchedulePoint(currentTime, queuedUntil, options = {}) {
  const now = Number(currentTime) || 0;
  const lead = Math.max(0.02, Number(options.lead) || 0.12);
  const maxLead = Math.max(lead, Number(options.maxLead) || 0.6);
  const ideal = now + lead;
  const queued = Number(queuedUntil);
  if (!Number.isFinite(queued) || queued <= 0) return { startAt: ideal, dropped: true, underrun: false };
  if (queued - now > maxLead) return { startAt: ideal, dropped: true, underrun: false };
  if (queued < ideal) return { startAt: ideal, dropped: false, underrun: true };
  return { startAt: queued, dropped: false, underrun: false };
}

export class LiveInputEngine {
  constructor(engine, { onChange = () => {} } = {}) {
    this.engine = engine;
    this.onChange = onChange;
    this.mode = 'idle';
    this.running = false;
    this.tone = 'idle';
    this.status = 'Idle. Choose a source and tap Start live input.';
    this.level = 0;
    this.sourceLabel = '';
    this.devices = [];
    this.errors = '';
    this._mediaStream = null;
    this._sourceNode = null;
    this._inputGain = null;
    this._analyser = null;
    this._analyserBuf = null;
    this._detach = null;
    this._stemGains = {};
    this._stemDetaches = [];
    this._ws = null;
    this._osc = null;
    this._timer = null;
    this._playGain = null;
    this._hello = null;
    this._nextStart = 0;
    this._sources = new Set();
    this._blocks = 0;
    this._dropped = 0;
    this._underruns = 0;
  }

  get context() { return this.engine.ctx; }
  get sampleRate() { return this.engine.ctx?.sampleRate || LIVE_SAMPLE_RATE; }

  capabilities() { return liveCapabilities(); }

  snapshot() {
    const latencyMs = this.running && this.mode === 'stream' && this.context
      ? Math.max(0, Math.round((this._nextStart - this.context.currentTime) * 1000))
      : 0;
    return {
      mode: this.mode,
      running: this.running,
      tone: this.tone,
      status: this.status,
      level: this.level,
      source: this.sourceLabel,
      errors: this.errors,
      devices: this.devices.map((d) => ({ ...d })),
      blocks: this._blocks,
      dropped: this._dropped,
      underruns: this._underruns,
      latencyMs,
      sampleRate: this.sampleRate,
      channels: this._hello?.totalChannels || LIVE_CHANNELS,
      streamMode: this._hello?.mode || 'mix',
      stems: this._hello?.stems || [],
      capabilities: this.capabilities()
    };
  }

  async refreshDevices() {
    const caps = this.capabilities();
    this.devices = [];
    if (!caps.enumerateDevices) return this.devices;
    try {
      const list = await navigator.mediaDevices.enumerateDevices();
      this.devices = list
        .filter((device) => device.kind === 'audioinput')
        .map((device, index) => ({ deviceId: device.deviceId, label: device.label || `Microphone ${index + 1}` }));
    } catch (err) {
      this.errors = `Could not list microphones: ${err?.message || err}`;
    }
    return this.devices;
  }

  async startDevice(deviceId = '') {
    if (!this.capabilities().getUserMedia) throw new Error('This browser has no getUserMedia. Use the test tone or the PC server stream.');
    this.stop();
    await this.engine.ensureRunning();
    const ctx = this.engine.ctx;
    const audio = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };
    if (deviceId) audio.deviceId = { exact: deviceId };
    const stream = await navigator.mediaDevices.getUserMedia({ audio, video: false });
    this._mediaStream = stream;
    this._sourceNode = ctx.createMediaStreamSource(stream);
    this.sourceLabel = stream.getAudioTracks?.()[0]?.label || 'Live microphone';
    this._setupInput(this._sourceNode, 'device', 0.9);
    this._setStatus(`Listening to ${this.sourceLabel}. This audio now flows through the mixer, FX, master EQ and recording.`, 'ok');
    return this.snapshot();
  }

  async startTone() {
    this.stop();
    await this.engine.ensureRunning();
    const ctx = this.engine.ctx;
    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.value = 220;
    this._osc = osc;
    this._sourceNode = osc;
    this.sourceLabel = 'Test tone · 220 Hz';
    this._setupInput(osc, 'tone', 0.18);
    osc.start();
    this._setStatus('Playing a generated 220 Hz test tone through the mixer. This is a test signal, not a microphone recording.', 'ok');
    return this.snapshot();
  }

  _setupInput(node, mode, gainValue) {
    const ctx = this.engine.ctx;
    const gain = ctx.createGain();
    gain.gain.value = gainValue;
    node.connect(gain);
    this._inputGain = gain;
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    analyser.smoothingTimeConstant = 0.2;
    gain.connect(analyser);
    this._analyser = analyser;
    this._analyserBuf = new Float32Array(512);
    this._detach = this.engine.attachLiveNode(gain, 'mix');
    this.mode = mode;
    this.running = true;
    this.errors = '';
    this._blocks = 0;
    this._dropped = 0;
    this._underruns = 0;
    if (!this._timer) this._timer = setInterval(() => this._tick(), 90);
    this._notify();
  }

  async startStream(url) {
    const target = String(url || '').trim();
    if (!/^wss?:\/\//i.test(target)) throw new Error('Use a wss:// (or ws:// on localhost) live stream address.');
    if (typeof WebSocket !== 'function') throw new Error('This browser has no WebSocket support.');
    this.stop();
    await this.engine.ensureRunning();
    const ctx = this.engine.ctx;
    this.mode = 'stream';
    this.running = false;
    this._hello = null;
    this._nextStart = 0;
    this._blocks = 0;
    this._dropped = 0;
    this._underruns = 0;
    this.sourceLabel = target;
    this._setStatus('Connecting to the PC live stream…', 'idle');
    const ws = new WebSocket(target);
    ws.binaryType = 'arraybuffer';
    this._ws = ws;
    ws.addEventListener('open', () => { this.errors = ''; });
    ws.addEventListener('message', (event) => {
      try {
        if (typeof event.data === 'string') this._handleHello(event.data);
        else if (this._hello?.mode === 'stems') this._handleStemsPcm(event.data);
        else this._handlePcm(event.data);
      } catch (err) { this._streamError(err); }
    });
    ws.addEventListener('error', () => {
      this._streamError(new Error('The PC live stream failed to connect. Check the wss:// address and certificate.'));
    });
    ws.addEventListener('close', () => {
      this._ws = null;
      if (this.mode === 'stream' && this.running) {
        this.running = false;
        this._setStatus('The PC live stream closed. The studio keeps playing its loaded track.', 'warn');
      }
    });
    return this.snapshot();
  }

  _handleHello(text) {
    const hello = parseLiveHello(text);
    this._hello = hello;
    this._nextStart = this.context.currentTime + 0.14;
    this._setupStreamOutputs(hello);
    this.sourceLabel = hello.mode === 'stems'
      ? `PC four-stem stream · ${hello.source} · ${(hello.sampleRate / 1000).toFixed(1)} kHz`
      : `PC stream · ${hello.source} · ${(hello.sampleRate / 1000).toFixed(1)} kHz`;
    if (hello.error) {
      this.running = false;
      this._setStatus(hello.error, 'warn');
      return;
    }
    this.running = true;
    if (!this._timer) this._timer = setInterval(() => this._tick(), 90);
    this._setStatus(
      hello.mode === 'stems'
        ? 'Streaming four live stems from your PC into the faders, mute/solo, FX racks, master EQ and recording. Chunks arrive in bursts; late audio is dropped rather than adding delay.'
        : 'Streaming live audio from your PC. Blocks are buffered 120 ms ahead; late blocks are dropped instead of adding delay.',
      'ok'
    );
  }

  _setupStreamOutputs(hello) {
    const ctx = this.engine.ctx;
    for (const gain of Object.values(this._stemGains)) {
      try { gain.disconnect(); } catch (_) { /* already disconnected */ }
    }
    for (const detach of this._stemDetaches) { try { detach(); } catch (_) { /* already detached */ } }
    this._stemGains = {};
    this._stemDetaches = [];
    if (hello.mode === 'stems') {
      const meterBus = ctx.createGain();
      meterBus.gain.value = 1;
      this._playGain = meterBus;
      for (const key of hello.stems) {
        const gain = ctx.createGain();
        gain.gain.value = 1;
        gain.connect(meterBus);
        this._stemGains[key] = gain;
        this._stemDetaches.push(this.engine.attachLiveNode(gain, key));
      }
    } else {
      const gain = ctx.createGain();
      gain.gain.value = 0.9;
      this._playGain = gain;
      this._detach = this.engine.attachLiveNode(gain, 'mix');
    }
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    analyser.smoothingTimeConstant = 0.2;
    this._playGain.connect(analyser);
    this._analyser = analyser;
    this._analyserBuf = new Float32Array(512);
  }

  _handleStemsPcm(data) {
    if (!this.running || !this._hello || this._hello.mode !== 'stems' || !this._playGain) return;
    const ctx = this.engine.ctx;
    const { sampleRate, stems } = this._hello;
    const decoded = decodePcm16(data, 8);
    if (!decoded.frames) return;
    const duration = decoded.frames / sampleRate;
    const point = liveSchedulePoint(ctx.currentTime, this._nextStart, { duration, lead: 0.2, maxLead: 8.0 });
    if (point.dropped) this._dropped += 1;
    if (point.underrun) this._underruns += 1;
    this._blocks += 1;
    for (let index = 0; index < stems.length; index++) {
      const target = this._stemGains[stems[index]];
      const left = decoded.channels[index * 2];
      const right = decoded.channels[index * 2 + 1] || left;
      if (!target || !left) continue;
      const buffer = ctx.createBuffer(2, decoded.frames, sampleRate);
      buffer.copyToChannel(left, 0);
      buffer.copyToChannel(right, 1);
      const node = ctx.createBufferSource();
      node.buffer = buffer;
      node.connect(target);
      node.start(point.startAt);
      this._sources.add(node);
      node.addEventListener('ended', () => {
        this._sources.delete(node);
        try { node.disconnect(); } catch (_) { /* already disconnected */ }
      });
    }
    this._nextStart = point.startAt + duration;
  }

  _handlePcm(data) {
    if (!this.running || !this._hello || !this._playGain) return;
    const ctx = this.engine.ctx;
    const { sampleRate, channels } = this._hello;
    const decoded = decodePcm16(data, channels);
    if (!decoded.frames) return;
    const duration = decoded.frames / sampleRate;
    const point = liveSchedulePoint(ctx.currentTime, this._nextStart, { duration, lead: 0.12, maxLead: 0.6 });
    if (point.dropped) this._dropped += 1;
    if (point.underrun) this._underruns += 1;
    this._blocks += 1;
    const buffer = ctx.createBuffer(decoded.channels.length, decoded.frames, sampleRate);
    for (let c = 0; c < decoded.channels.length; c++) buffer.copyToChannel(decoded.channels[c], c);
    const node = ctx.createBufferSource();
    node.buffer = buffer;
    node.connect(this._playGain);
    node.start(point.startAt);
    this._nextStart = point.startAt + duration;
    this._sources.add(node);
    node.addEventListener('ended', () => {
      this._sources.delete(node);
      try { node.disconnect(); } catch (_) { /* already disconnected */ }
    });
  }

  _streamError(err) {
    const message = err?.message || String(err);
    this.errors = message;
    this._setStatus(message, 'warn');
  }

  _tick() {
    if (!this.running || !this._analyser) return;
    try {
      this._analyser.getFloatTimeDomainData(this._analyserBuf);
      let peak = 0;
      for (let i = 0; i < this._analyserBuf.length; i++) {
        const value = Math.abs(this._analyserBuf[i]);
        if (value > peak) peak = value;
      }
      this.level = Math.min(1, peak * 1.6);
    } catch (_) { this.level = 0; }
    this._notify();
  }

  stop() {
    if (this._timer) { clearInterval(this._timer); this._timer = null; }
    if (this._ws) {
      try { this._ws.close(); } catch (_) { /* already closed */ }
      this._ws = null;
    }
    for (const node of this._sources) { try { node.stop(); } catch (_) { /* already ended */ } }
    this._sources.clear();
    if (this._osc) { try { this._osc.stop(); } catch (_) { /* already stopped */ } this._osc = null; }
    if (this._sourceNode) { try { this._sourceNode.disconnect(); } catch (_) { /* already disconnected */ } this._sourceNode = null; }
    if (this._mediaStream) {
      try { for (const track of this._mediaStream.getTracks()) track.stop(); } catch (_) { /* already stopped */ }
      this._mediaStream = null;
    }
    if (this._inputGain) { try { this._inputGain.disconnect(); } catch (_) { /* already disconnected */ } this._inputGain = null; }
    if (this._analyser) { try { this._analyser.disconnect(); } catch (_) { /* already disconnected */ } this._analyser = null; }
    if (this._playGain) { try { this._playGain.disconnect(); } catch (_) { /* already disconnected */ } this._playGain = null; }
    for (const gain of Object.values(this._stemGains)) {
      try { gain.disconnect(); } catch (_) { /* already disconnected */ }
    }
    for (const detach of this._stemDetaches) { try { detach(); } catch (_) { /* already detached */ } }
    this._stemGains = {};
    this._stemDetaches = [];
    if (typeof this._detach === 'function') { try { this._detach(); } catch (_) { /* already detached */ } this._detach = null; }
    const wasActive = this.running || this.mode !== 'idle';
    this.running = false;
    this.mode = 'idle';
    this.level = 0;
    this._hello = null;
    this._nextStart = 0;
    if (wasActive) this._setStatus('Live input stopped. The studio is back to its loaded track.', 'idle');
    return this.snapshot();
  }

  _setStatus(message, tone = 'idle') {
    this.status = message;
    this.tone = tone;
    this._notify();
  }

  _notify() {
    try { this.onChange(this.snapshot()); } catch (_) { /* UI callback must not break audio */ }
  }
}
