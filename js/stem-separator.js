/**
 * Audio decoding + fast, fully local 4-stem DSP split.
 *
 * This is a heuristic DSP separator (not an AI model): it extracts a stereo
 * center image for vocals, band-limits it, gates transients into drums, derives
 * bass from the low band and uses the residual as "other". It runs in about a
 * second for a typical song and works offline. For clean AI stems use the
 * optional Demucs server in /server.
 */
import { clamp } from './ui-utils.js';
import { STEM_KEYS } from './audio-engine.js';

function getOfflineCtor() {
  return window.OfflineAudioContext || window.webkitOfflineAudioContext;
}

export function browserCapabilities() {
  const AC = window.AudioContext || window.webkitAudioContext;
  return {
    audioContext: Boolean(AC),
    audioWorklet: typeof AudioWorkletNode !== 'undefined' && Boolean(AC?.prototype?.constructor),
    offlineRender: Boolean(getOfflineCtor()),
    mediaRecorder: typeof MediaRecorder !== 'undefined',
    mediaStreamDestination: Boolean(AC?.prototype && 'createMediaStreamDestination' in AC.prototype),
    webCrypto: Boolean(globalThis.crypto?.subtle),
    webGpu: 'gpu' in navigator,
    fileSystemAccess: 'showOpenFilePicker' in window,
    audioSession: 'audioSession' in navigator,
    serviceWorker: 'serviceWorker' in navigator,
    storageEstimate: Boolean(navigator.storage?.estimate),
    standalone: window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone === true
  };
}

export function decodeAudioArrayBuffer(arrayBuffer, ctx) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (buf) => { if (!settled) { settled = true; resolve(buf); } };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err instanceof Error ? err : new Error('The browser could not decode this audio file.'));
    };
    try {
      // Safari may detach the buffer it is given; decode a copy.
      const copy = arrayBuffer.slice(0);
      const maybePromise = ctx.decodeAudioData(copy, done, fail);
      if (maybePromise && typeof maybePromise.then === 'function') maybePromise.then(done, fail);
    } catch (err) {
      fail(err);
    }
  });
}

export async function decodeAudioBlob(blob, ctx) {
  const arr = await blob.arrayBuffer();
  return decodeAudioArrayBuffer(arr, ctx);
}

function toStereoBuffer(ctx, buffer) {
  if (buffer.numberOfChannels === 2) return buffer;
  const out = ctx.createBuffer(2, buffer.length, buffer.sampleRate);
  const src = buffer.getChannelData(0);
  out.getChannelData(0).set(src);
  out.getChannelData(1).set(src);
  return out;
}

async function renderFiltered(sourceBuffer, buildGraph) {
  const AC = getOfflineCtor();
  if (!AC) throw new Error('Offline audio rendering is not supported in this browser.');
  const sr = sourceBuffer.sampleRate;
  const off = new AC(2, sourceBuffer.length, sr);
  const src = off.createBufferSource();
  src.buffer = sourceBuffer;
  const tail = buildGraph(off, src);
  tail.connect(off.destination);
  src.start(0);
  return off.startRendering();
}

function uiYield() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Fast local separation. Returns AudioBuffers at the same sample rate/length
 * as the input. Summing the four stems reproduces the input exactly before
 * any fader or FX processing.
 */
export async function separateInstant(ctx, inputBuffer, opts = {}) {
  if (!inputBuffer) throw new Error('No decoded audio to separate.');
  const progress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};
  const sr = inputBuffer.sampleRate;
  const len = inputBuffer.length;
  const stereo = toStereoBuffer(ctx, inputBuffer);
  const mixL = stereo.getChannelData(0);
  const mixR = stereo.getChannelData(1);
  const hasR = inputBuffer.numberOfChannels > 1;

  progress({ percent: 6, label: 'Analyzing stereo image and transients…' });
  await uiYield();

  // Mono center estimate (mid channel with side-energy suppression).
  const center = ctx.createBuffer(1, len, sr);
  const centerData = center.getChannelData(0);
  const transient = new Float32Array(len);
  let fast = 0;
  let slow = 0;
  const fastAtk = Math.exp(-1 / (sr * 0.003));
  const fastRel = Math.exp(-1 / (sr * 0.085));
  const slowAtk = Math.exp(-1 / (sr * 0.022));
  const slowRel = Math.exp(-1 / (sr * 0.310));
  for (let i = 0; i < len; i++) {
    const l = mixL[i], r = hasR ? mixR[i] : l;
    const mid = (l + r) * 0.5;
    const side = (l - r) * 0.5;
    const centered = mid * Math.max(0, 1 - Math.abs(side) / (Math.abs(mid) + 0.012));
    centerData[i] = centered;
    const a = Math.max(Math.abs(l), Math.abs(r));
    fast = a > fast ? fastAtk * fast + (1 - fastAtk) * a : fastRel * fast + (1 - fastRel) * a;
    slow = a > slow ? slowAtk * slow + (1 - slowAtk) * a : slowRel * slow + (1 - slowRel) * a;
    const tr = Math.max(0, fast - slow * 1.06) / (fast + 0.015);
    transient[i] = clamp(tr * 1.75, 0, 1);
  }

  progress({ percent: 22, label: 'Extracting low band (bass + kick)…' });
  await uiYield();
  const bass = await renderFiltered(stereo, (off, src) => {
    const lp1 = off.createBiquadFilter();
    lp1.type = 'lowpass'; lp1.frequency.value = 150; lp1.Q.value = 0.68;
    const lp2 = off.createBiquadFilter();
    lp2.type = 'lowpass'; lp2.frequency.value = 150; lp2.Q.value = 0.68;
    src.connect(lp1); lp1.connect(lp2);
    return lp2;
  });

  progress({ percent: 42, label: 'Isolating transient percussion…' });
  await uiYield();
  const drums = await renderFiltered(stereo, (off, src) => {
    const hp1 = off.createBiquadFilter();
    hp1.type = 'highpass'; hp1.frequency.value = 48; hp1.Q.value = 0.68;
    const hp2 = off.createBiquadFilter();
    hp2.type = 'highpass'; hp2.frequency.value = 68; hp2.Q.value = 0.68;
    src.connect(hp1); hp1.connect(hp2);
    return hp2;
  });

  progress({ percent: 60, label: 'Building center-band vocal estimate…' });
  await uiYield();
  const vocals = await renderFiltered(center, (off, src) => {
    const hp = off.createBiquadFilter();
    hp.type = 'highpass'; hp.frequency.value = 185; hp.Q.value = 0.7;
    const presence = off.createBiquadFilter();
    presence.type = 'peaking'; presence.frequency.value = 2100; presence.Q.value = 0.85; presence.gain.value = 2.2;
    const lp = off.createBiquadFilter();
    lp.type = 'lowpass'; lp.frequency.value = 5800; lp.Q.value = 0.7;
    src.connect(hp); hp.connect(presence); presence.connect(lp);
    return lp;
  });

  progress({ percent: 82, label: 'Balancing vocals, drums, bass and residual…' });
  await uiYield();
  const other = ctx.createBuffer(2, len, sr);
  const bassL = bass.getChannelData(0), bassR = bass.getChannelData(1);
  const drumsL = drums.getChannelData(0), drumsR = drums.getChannelData(1);
  const vocalsL = vocals.getChannelData(0), vocalsR = vocals.getChannelData(1);
  const otherL = other.getChannelData(0), otherR = other.getChannelData(1);
  for (let i = 0; i < len; i++) {
    const gate = transient[i];
    const lowL = bassL[i];
    const lowR = bassR[i];
    // Move transient low-end energy (kick) into Drums and leave sustained bass.
    const drumsOutL = drumsL[i] * Math.pow(gate, 0.58) * 1.15 + lowL * gate * 0.82;
    const drumsOutR = drumsR[i] * Math.pow(gate, 0.58) * 1.15 + lowR * gate * 0.82;
    const bassOutL = lowL * (1 - gate * 0.52);
    const bassOutR = lowR * (1 - gate * 0.52);
    const vocGate = (1 - gate * 0.8) * 1.04;
    const vocOutL = vocalsL[i] * vocGate;
    const vocOutR = vocalsR[i] * vocGate;
    drumsL[i] = drumsOutL; drumsR[i] = drumsOutR;
    bassL[i] = bassOutL; bassR[i] = bassOutR;
    vocalsL[i] = vocOutL; vocalsR[i] = vocOutR;
    // Residual keeps everything else and makes the four stems sum to the mix.
    otherL[i] = mixL[i] - vocOutL - drumsOutL - bassOutL;
    otherR[i] = mixR[i] - vocOutR - drumsOutR - bassOutR;
  }

  progress({ percent: 100, label: 'Instant split ready' });
  return {
    stems: { vocals, drums, bass, other },
    method: 'instant',
    note: 'Fast local DSP split (center / band / transient heuristics), not AI. Bleed is expected; use Demucs for cleaner stems.'
  };
}

export function stemsFromBuffers(map) {
  for (const key of STEM_KEYS) {
    if (!map[key]) throw new Error(`Missing ${key} stem`);
  }
  return { vocals: map.vocals, drums: map.drums, bass: map.bass, other: map.other };
}
