/** Pocket Remix Studio audio engine: 4-stem transport, FX, meters and WAV bounce. */
import { clamp, audioBufferToWavBlob } from './ui-utils.js';
import { EFFECT_IDS, EffectRack, createReverbImpulse, defaultRackValues } from './effects-rack.js';

export const STEM_KEYS = ['vocals', 'drums', 'bass', 'other'];
export const STEM_META = {
  vocals: { name: 'Vocals', short: 'VOC', color: '#ff4d8d' },
  drums: { name: 'Drums', short: 'DRM', color: '#ffb020' },
  bass: { name: 'Bass', short: 'BAS', color: '#4d8bff' },
  other: { name: 'Other', short: 'OTH', color: '#2ee6b6' }
};

const TARGETS = ['mix', ...STEM_KEYS];
const mod = (x, m) => ((x % m) + m) % m;

function reversedCopy(ctx, buffer) {
  const out = ctx.createBuffer(2, buffer.length, buffer.sampleRate);
  for (let c = 0; c < 2; c++) {
    const src = buffer.getChannelData(Math.min(c, buffer.numberOfChannels - 1));
    const dst = out.getChannelData(c);
    for (let i = 0, j = src.length - 1; i < src.length; i++, j--) dst[i] = src[j];
  }
  return out;
}

function offlinePitchShift(buffer, factor, offline) {
  if (!Number.isFinite(factor) || factor <= 0) return buffer;
  if (Math.abs(factor - 1) < 0.0007) return buffer;
  const sr = buffer.sampleRate;
  const len = buffer.length;
  const ch = Math.min(2, buffer.numberOfChannels);
  const out = offline.createBuffer(ch, len, sr);
  const G = 2048;
  const inc = (factor - 1) / G;
  const inputs = [];
  for (let c = 0; c < ch; c++) inputs.push(buffer.getChannelData(Math.min(c, buffer.numberOfChannels - 1)));
  const outputs = [];
  for (let c = 0; c < ch; c++) outputs.push(out.getChannelData(c));
  const tempL = new Float32Array(len);
  const tempR = ch > 1 ? new Float32Array(len) : null;
  for (let n = 0; n < len; n++) {
    const phi0 = mod(inc * n, 1);
    const phi1 = mod(0.5 + inc * n, 1);
    const s0 = Math.sin(Math.PI * phi0), s1 = Math.sin(Math.PI * phi1);
    const g0 = s0 * s0, g1 = s1 * s1;
    const read0 = n - ((1 - phi0) * G + 2);
    const read1 = n - ((1 - phi1) * G + 2);
    const v0 = sampleAt(inputs[0], read0);
    const v1 = sampleAt(inputs[0], read1);
    tempL[n] = v0 * g0 + v1 * g1;
    if (tempR) {
      const w0 = sampleAt(inputs[1], read0);
      const w1 = sampleAt(inputs[1], read1);
      tempR[n] = w0 * g0 + w1 * g1;
    }
  }
  // Remove the initial latency so the first sample of the source stays at t = 0.
  const trim = Math.max(0, Math.round((G / 2 + 2) / factor));
  const fade = Math.min(Math.floor(sr * 0.004), Math.floor(len / 4));
  for (let i = 0; i < len; i++) {
    const j = i + trim;
    let l = j < len ? tempL[j] : 0;
    let r = tempR ? (j < len ? tempR[j] : 0) : l;
    if (i < fade) { const a = i / fade; l *= a; r *= a; }
    if (i > len - 1 - fade) { const a = (len - 1 - i) / fade; l *= a; r *= a; }
    outputs[0][i] = l;
    if (ch > 1) outputs[1][i] = r;
  }
  return out;

  function sampleAt(data, pos) {
    if (pos < 0 || pos > data.length - 1.001) return 0;
    const i = Math.floor(pos);
    const f = pos - i;
    return data[i] + (data[i + 1] - data[i]) * f;
  }
}

function normalizeBuffer(buffer, ceiling = 0.98) {
  let peak = 0;
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const d = buffer.getChannelData(c);
    for (let i = 0; i < d.length; i++) { const a = Math.abs(d[i]); if (a > peak) peak = a; }
  }
  if (peak <= ceiling || peak < 1e-6) return;
  const gain = ceiling / peak;
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const d = buffer.getChannelData(c);
    for (let i = 0; i < d.length; i++) d[i] *= gain;
  }
}

function applyEdgeFades(buffer, seconds = 0.004) {
  const sr = buffer.sampleRate;
  const n = Math.min(Math.floor(sr * seconds), Math.floor(buffer.length / 4));
  if (n <= 0) return;
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const d = buffer.getChannelData(c);
    for (let i = 0; i < n; i++) {
      const g = i / n;
      d[i] *= g;
      d[d.length - 1 - i] *= g;
    }
  }
}

export class AudioEngine {
  constructor() {
    this.ctx = null;
    this.initialized = false;
    this.bitcrusherWorklet = false;
    this.pitchWorklet = false;
    this.keyLockActive = false;
    this.loaded = false;
    this.stems = null;
    this.reversed = null;
    this.duration = 0;
    this.bpm = 100;
    this.beatOffset = 0;
    this.tempo = 1;
    this.pitchSemitones = 0;
    this.brakeFactor = 1;
    this.quantize = 1;
    this.reverse = false;
    this.playing = false;
    this.pausedPos = 0;
    this.anchorCtx = 0;
    this.anchorPos = 0;
    this.loop = null;
    this.scheduled = null;
    this.holdLoop = null;
    this.sources = [];
    this.oldSources = [];
    this.samplerBus = null;
    this.mediaDest = null;
    this._listeners = new Map();
    this._meterBuf = null;
    this._autoSafety = 1;
    this._limiterHotUntil = 0;
    this._limiterLastAdjust = 0;
    this.faderGains = {};
    this.stemAnalysers = {};
    this.pitchNodes = {};
    this.racks = {};
  }

  on(event, cb) {
    if (!this._listeners.has(event)) this._listeners.set(event, new Set());
    this._listeners.get(event).add(cb);
    return () => this._listeners.get(event)?.delete(cb);
  }

  _emit(event, payload) {
    const set = this._listeners.get(event);
    if (set) for (const cb of set) { try { cb(payload); } catch (err) { console.error(err); } }
  }

  async init() {
    if (this.initialized) { await this.resume(); return; }
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) throw new Error('This browser does not support the Web Audio API.');
    try { this.ctx = new AC({ latencyHint: 'interactive' }); }
    catch (_) { this.ctx = new AC(); }

    if (this.ctx.audioWorklet) {
      const load = async (file, flag) => {
        try {
          await this.ctx.audioWorklet.addModule(new URL(file, import.meta.url).href);
          this[flag] = true;
        } catch (err) {
          console.warn(`AudioWorklet ${file} failed to load:`, err);
          this[flag] = false;
        }
      };
      await load('./bitcrusher-worklet.js', 'bitcrusherWorklet');
      await load('./pitch-shifter-worklet.js', 'pitchWorklet');
    }

    this._buildGraph();
    this.initialized = true;
    this._emit('init', { keyLock: this.keyLockActive, bitcrusher: this.bitcrusherWorklet });
  }

  async resume() {
    if (!this.ctx) return;
    if (this.ctx.state !== 'running') {
      try { await this.ctx.resume(); } catch (err) { console.warn('AudioContext resume failed', err); }
    }
  }

  _buildGraph() {
    const ctx = this.ctx;
    const impulse = createReverbImpulse(ctx);
    for (const target of TARGETS) {
      this.racks[target] = new EffectRack(ctx, { useWorklet: this.bitcrusherWorklet, impulse });
      this.racks[target].setValue('reverb', 0, 0.5);
    }

    this.masterSum = ctx.createGain();
    this.masterSum.gain.value = 1;
    this.pitchNodes = {};
    this.stemGains = {};
    this.stemAnalysers = {};

    for (const key of STEM_KEYS) {
      const fader = ctx.createGain();
      fader.gain.value = 0.82;
      this.faderGains[key] = fader;

      if (this.pitchWorklet && typeof AudioWorkletNode !== 'undefined') {
        try {
          const node = new AudioWorkletNode(ctx, 'pitch-shifter', {
            numberOfInputs: 1,
            numberOfOutputs: 1,
            outputChannelCount: [2],
            channelCount: 2,
            channelCountMode: 'explicit',
            channelInterpretation: 'speakers'
          });
          node.connect(fader);
          this.pitchNodes[key] = node;
        } catch (err) {
          console.warn('Pitch shifter node failed', err);
        }
      }

      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      analyser.smoothingTimeConstant = 0.16;
      fader.connect(this.racks[key].input);
      this.racks[key].output.connect(analyser);
      analyser.connect(this.masterSum);
      this.stemAnalysers[key] = analyser;
    }

    this.keyLockActive = STEM_KEYS.every((k) => Boolean(this.pitchNodes[k]));
    this._meterBuf = new Float32Array(512);

    // Master chain: sum -> mix FX -> 3-band EQ -> compressor -> master -> safety -> analyser/out.
    this.masterSum.connect(this.racks.mix.input);
    this.masterLow = ctx.createBiquadFilter();
    this.masterLow.type = 'lowshelf'; this.masterLow.frequency.value = 100; this.masterLow.gain.value = 0;
    this.masterMid = ctx.createBiquadFilter();
    this.masterMid.type = 'peaking'; this.masterMid.frequency.value = 1000; this.masterMid.Q.value = 0.85; this.masterMid.gain.value = 0;
    this.masterHigh = ctx.createBiquadFilter();
    this.masterHigh.type = 'highshelf'; this.masterHigh.frequency.value = 8000; this.masterHigh.gain.value = 0;

    this.compressor = ctx.createDynamicsCompressor();
    this.compressor.threshold.value = -9;
    this.compressor.knee.value = 8;
    this.compressor.ratio.value = 14;
    this.compressor.attack.value = 0.002;
    this.compressor.release.value = 0.16;

    this.masterGain = ctx.createGain(); this.masterGain.gain.value = 0.85;
    this.safetyGain = ctx.createGain(); this.safetyGain.gain.value = 1;
    this.masterAnalyser = ctx.createAnalyser();
    this.masterAnalyser.fftSize = 512;
    this.masterAnalyser.smoothingTimeConstant = 0.16;

    this.racks.mix.output.connect(this.masterLow);
    this.masterLow.connect(this.masterMid);
    this.masterMid.connect(this.masterHigh);
    this.masterHigh.connect(this.compressor);
    this.compressor.connect(this.masterGain);
    this.masterGain.connect(this.safetyGain);
    this.safetyGain.connect(this.masterAnalyser);
    this.masterAnalyser.connect(ctx.destination);

    this.samplerBus = ctx.createGain();
    this.samplerBus.gain.value = 1;
    this.samplerBus.connect(this.masterSum);

    if (ctx.createMediaStreamDestination) {
      this.mediaDest = ctx.createMediaStreamDestination();
      this.masterAnalyser.connect(this.mediaDest);
    }

    this._applyPitchCents();
    this._applyNodeRates();
    this._updateRackTiming();
  }

  pitchRatio() { return Math.pow(2, this.pitchSemitones / 12); }

  _nativeRate() {
    const r = this.tempo * this.brakeFactor * (this.keyLockActive ? 1 : this.pitchRatio());
    return clamp(r, 0.25, 4);
  }

  getEffectiveBpm() {
    const b = this.bpm * this.tempo * this.brakeFactor * (this.keyLockActive ? 1 : this.pitchRatio());
    return Number.isFinite(b) ? b : this.bpm;
  }

  _updateRackTiming() {
    if (!this.ctx || !this.racks) return;
    const outBeat = 60 / Math.max(20, this.getEffectiveBpm());
    for (const target of TARGETS) this.racks[target]?.updateTiming(outBeat);
  }

  _applyPitchCents() {
    if (!this.pitchNodes) return;
    const cents = this.keyLockActive ? clamp(1200 * Math.log2(this.pitchRatio() / this.tempo), -4800, 4800) : 0;
    for (const key of STEM_KEYS) {
      const node = this.pitchNodes[key];
      const param = node?.parameters?.get('cents');
      if (param) param.value = cents;
    }
  }

  _applyNodeRates() {
    if (!this.ctx) return;
    const rate = this._nativeRate();
    const now = this.ctx.currentTime;
    const apply = (list) => {
      for (const { node } of list) {
        try { node.playbackRate.cancelScheduledValues(now); node.playbackRate.setValueAtTime(rate, now); }
        catch (_) { try { node.playbackRate.value = rate; } catch (__) { /* stopped */ } }
      }
    };
    apply(this.sources);
    apply(this.oldSources);
  }

  _resyncAfterRateChange(mutator) {
    if (!this.ctx) return;
    const wasPlaying = this.playing;
    let pos = 0;
    if (wasPlaying) pos = this.getSourcePos();
    mutator();
    if (wasPlaying) {
      this._commitScheduled();
      this.anchorCtx = this.ctx.currentTime;
      this.anchorPos = pos;
    }
    this._applyNodeRates();
    this._applyPitchCents();
    this._updateRackTiming();
  }

  setBeatGrid(bpm, offset = 0) {
    const b = clamp(Number(bpm) || 100, 40, 240);
    this.bpm = b;
    const beatDur = 60 / b;
    this.beatOffset = mod(Number(offset) || 0, beatDur);
    this._updateRackTiming();
    this._emit('grid', { bpm: this.bpm, offset: this.beatOffset });
  }

  setQuantize(beats) { this.quantize = clamp(Number(beats) || 0, 0, 8); }

  setTempo(ratio) {
    const v = clamp(Number(ratio) || 1, 0.5, 1.5);
    if (Math.abs(v - this.tempo) < 1e-5) return;
    this._resyncAfterRateChange(() => { this.tempo = v; });
    this._emit('rate', { tempo: this.tempo, pitch: this.pitchSemitones });
  }

  setPitch(semitones) {
    const v = clamp(Number(semitones) || 0, -12, 12);
    if (Math.abs(v - this.pitchSemitones) < 1e-5) return;
    this._resyncAfterRateChange(() => { this.pitchSemitones = v; });
    this._emit('rate', { tempo: this.tempo, pitch: this.pitchSemitones });
  }

  setBrake(factor) {
    const v = clamp(Number(factor) || 1, 0.35, 1);
    if (Math.abs(v - this.brakeFactor) < 1e-4) return;
    this._resyncAfterRateChange(() => { this.brakeFactor = v; });
  }

  setMasterVolume(value) {
    if (!this.masterGain) return;
    this.masterGain.gain.setTargetAtTime(clamp(Number(value) || 0, 0, 1.2), this.ctx.currentTime, 0.012);
  }

  setStemGain(key, value) {
    const g = this.faderGains[key];
    if (!g) return;
    g.gain.setTargetAtTime(clamp(Number(value) || 0, 0, 1.2), this.ctx.currentTime, 0.008);
  }

  setMasterEq(low, mid, high) {
    if (!this.masterLow) return;
    const now = this.ctx.currentTime;
    this.masterLow.gain.setTargetAtTime(clamp(Number(low) || 0, -12, 12), now, 0.015);
    this.masterMid.gain.setTargetAtTime(clamp(Number(mid) || 0, -12, 12), now, 0.015);
    this.masterHigh.gain.setTargetAtTime(clamp(Number(high) || 0, -12, 12), now, 0.015);
  }

  setRackValue(target, effect, amount) {
    if (!this.racks[target] || !EFFECT_IDS.includes(effect)) return;
    const beatDur = 60 / Math.max(20, this.getEffectiveBpm());
    this.racks[target].setValue(effect, amount, beatDur);
  }

  async loadStems(stems, meta = {}) {
    if (!this.initialized) await this.init();
    if (!stems) throw new Error('No stems were provided.');
    for (const key of STEM_KEYS) {
      if (!stems[key] || typeof stems[key].getChannelData !== 'function') {
        throw new Error(`Missing the ${key} stem.`);
      }
    }
    this._stopAllSources(this.ctx.currentTime + 0.008);
    const durations = STEM_KEYS.map((k) => stems[k].duration);
    this.duration = Math.min(...durations);
    if (!(this.duration > 0.25)) throw new Error('The decoded audio is too short to remix.');
    this.stems = { vocals: stems.vocals, drums: stems.drums, bass: stems.bass, other: stems.other };
    this.reversed = null;
    this.reverse = false;
    this.playing = false;
    this.pausedPos = 0;
    this.anchorCtx = 0;
    this.anchorPos = 0;
    this.loop = null;
    this.scheduled = null;
    this.holdLoop = null;
    this.sources = [];
    this.oldSources = [];
    this.tempo = 1;
    this.pitchSemitones = 0;
    this.brakeFactor = 1;
    this._autoSafety = 1;
    if (this.safetyGain) this.safetyGain.gain.value = 1;
    this.loaded = true;
    this.bpm = clamp(Number(meta.bpm) || 100, 40, 240);
    const beatDur = 60 / this.bpm;
    this.beatOffset = mod(Number(meta.beatOffset ?? meta.offset ?? 0) || 0, beatDur);
    this._applyPitchCents();
    this._applyNodeRates();
    this._updateRackTiming();
    this._emit('trackloaded', { duration: this.duration, bpm: this.bpm, keyLock: this.keyLockActive });
  }

  /**
   * Connect an external live source (microphone, test tone or PC stream) into
   * the existing mixer: 'mix' enters the master sum before the mix FX rack,
   * master EQ, compressor and recording destination; a stem key enters that
   * stem's pitch/fader chain. Returns a disconnect function.
   */
  attachLiveNode(node, target = 'mix') {
    if (!this.initialized) throw new Error('The audio engine is not ready.');
    let destination;
    if (target === 'mix') destination = this.masterSum;
    else if (STEM_KEYS.includes(target)) destination = this.pitchNodes[target] || this.faderGains[target];
    else throw new Error(`Unknown live target: ${target}`);
    if (!destination) throw new Error('The audio engine has no matching input.');
    node.connect(destination);
    return () => { try { node.disconnect(destination); } catch (_) { /* already disconnected */ } };
  }

  _getReversed(key) {
    if (!this.reversed) this.reversed = {};
    if (!this.reversed[key]) this.reversed[key] = reversedCopy(this.ctx, this.stems[key]);
    return this.reversed[key];
  }

  _stopNodes(list, when) {
    if (!list) return;
    const t = Math.max(when, this.ctx.currentTime);
    for (const { node } of list) {
      try { node.stop(t); } catch (_) { /* already stopped */ }
    }
  }

  _stopAllSources(when) {
    this._stopNodes(this.oldSources, when);
    this._stopNodes(this.sources, when);
    this.oldSources = [];
    this.sources = [];
  }

  _createSourceNodes(when, pos, loop) {
    const nodes = [];
    const rate = this._nativeRate();
    for (const key of STEM_KEYS) {
      const buf = this.reverse ? this._getReversed(key) : this.stems[key];
      if (!buf) continue;
      const node = this.ctx.createBufferSource();
      node.buffer = buf;
      node.playbackRate.value = rate;
      const dest = this.pitchNodes[key] || this.faderGains[key];
      node.connect(dest);

      let offset;
      let loopStart;
      let loopEnd;
      if (this.reverse) {
        offset = buf.duration - clamp(pos, 0, this.duration);
        if (loop) {
          loopStart = buf.duration - clamp(loop.end, 0, this.duration);
          loopEnd = buf.duration - clamp(loop.start, 0, this.duration);
        }
      } else {
        offset = clamp(pos, 0, this.duration);
        if (loop) { loopStart = loop.start; loopEnd = loop.end; }
      }
      if (loop && loopStart != null && loopEnd != null && loopEnd > loopStart + 0.005) {
        node.loop = true;
        node.loopStart = Math.max(0, Math.min(buf.duration - 0.005, loopStart));
        node.loopEnd = Math.max(node.loopStart + 0.005, Math.min(buf.duration, loopEnd));
      } else {
        node.loop = false;
      }
      offset = clamp(offset, 0, Math.max(0, buf.duration - 0.0005));
      node.start(Math.max(when, this.ctx.currentTime), offset);
      nodes.push({ key, node });
    }
    return nodes;
  }

  _commitScheduled() {
    if (!this.scheduled) return;
    if (this.ctx.currentTime >= this.scheduled.when - 0.0035) {
      const s = this.scheduled;
      this.scheduled = null;
      this.anchorCtx = s.when;
      this.anchorPos = s.pos;
      this.loop = s.loop;
      this.oldSources = [];
    }
  }

  _hardRestart(when, pos, loop) {
    const t = Math.max(when, this.ctx.currentTime + 0.012);
    this._stopNodes(this.oldSources, t);
    this._stopNodes(this.sources, t);
    this.oldSources = [];
    this.sources = this._createSourceNodes(t, pos, loop);
    this.anchorCtx = t;
    this.anchorPos = pos;
    this.loop = loop;
    this.scheduled = null;
  }

  _scheduleRestart(when, pos, loop) {
    const ctx = this.ctx;
    let t = Math.max(when, ctx.currentTime + 0.012);
    this._commitScheduled();

    if (this.scheduled && this.scheduled.when > ctx.currentTime + 0.004) {
      // There is a pending transition. Collapse the new action onto the same
      // musical boundary when possible; otherwise use the pending boundary so
      // old and new nodes never overlap or leave a gap.
      const oldWhen = this.scheduled.when;
      if (t > oldWhen - 0.02) t = oldWhen;
      this._stopNodes(this.oldSources, t);
      this._stopNodes(this.sources, t);
      const nodes = this._createSourceNodes(t, pos, loop);
      this.sources = nodes;
      this.scheduled = { when: t, pos, loop };
      return;
    }

    const audible = this.sources;
    this._stopNodes(this.oldSources, t);
    this._stopNodes(audible, t);
    this.oldSources = audible;
    this.sources = this._createSourceNodes(t, pos, loop);
    this.scheduled = { when: t, pos, loop };
  }

  getLoop() {
    return this.scheduled ? this.scheduled.loop : this.loop;
  }

  getSourcePos() {
    if (!this.loaded) return 0;
    if (!this.playing) return clamp(this.pausedPos, 0, this.duration);
    if (this.ctx.currentTime < this.anchorCtx) return clamp(this.anchorPos, 0, this.duration);
    this._commitScheduled();
    const dir = this.reverse ? -1 : 1;
    const rate = this._nativeRate();
    const elapsed = Math.max(0, this.ctx.currentTime - this.anchorCtx);
    if (this.loop) {
      const len = this.loop.end - this.loop.start;
      if (len > 0.01) {
        const anchor = clamp(this.anchorPos, this.loop.start, this.loop.end);
        if (dir > 0) {
          return this.loop.start + mod((anchor - this.loop.start) + elapsed * rate, len);
        }
        return this.loop.end - mod((this.loop.end - anchor) + elapsed * rate, len);
      }
    }
    const raw = this.anchorPos + dir * elapsed * rate;
    return clamp(raw, 0, this.duration);
  }

  /** Poll from the UI frame loop. Returns true once when playback naturally ends. */
  poll() {
    if (!this.loaded) return false;
    if (!this.playing) return false;
    this._commitScheduled();
    if (this.ctx.currentTime < this.anchorCtx) return false;
    const displayedLoop = this.scheduled ? this.scheduled.loop : this.loop;
    if (displayedLoop) return false; // native loop keeps playing
    if (this.loop) return false; // a pending exit will be handled at its boundary

    const dir = this.reverse ? -1 : 1;
    const rate = this._nativeRate();
    const elapsed = Math.max(0, this.ctx.currentTime - this.anchorCtx);
    const raw = this.anchorPos + dir * elapsed * rate;
    const ended = dir > 0 ? raw >= this.duration : raw <= 0;
    if (!ended) return false;
    this._stopAllSources(this.ctx.currentTime + 0.008);
    this.playing = false;
    this.pausedPos = dir > 0 ? this.duration : 0;
    this.anchorPos = this.pausedPos;
    this.loop = null;
    this.scheduled = null;
    this.holdLoop = null;
    this._emit('transport', { playing: false, ended: true });
    return true;
  }

  async play() {
    if (!this.loaded) throw new Error('Load a song first.');
    await this.ensureRunning();
    if (this.playing) return;
    let pos = this.pausedPos;
    if (this.reverse) {
      if (pos <= 0.02 || pos >= this.duration) pos = Math.max(0, this.duration - 0.03);
    } else if (pos >= this.duration - 0.02) {
      pos = 0;
    }
    if (this.loop) {
      if (pos < this.loop.start - 0.01 || pos > this.loop.end + 0.01) pos = this.reverse ? this.loop.end : this.loop.start;
    }
    this.playing = true;
    this.holdLoop = null;
    this._hardRestart(this.ctx.currentTime + 0.04, pos, this.loop);
    this._emit('transport', { playing: true });
  }

  async ensureRunning() {
    if (!this.initialized) await this.init();
    await this.resume();
  }

  pause() {
    if (!this.loaded || !this.playing) return;
    this._commitScheduled();
    const pos = this.getSourcePos();
    this._stopAllSources(this.ctx.currentTime + 0.012);
    this.playing = false;
    this.pausedPos = pos;
    this.anchorPos = pos;
    this.anchorCtx = 0;
    this.loop = this.scheduled ? this.scheduled.loop : this.loop;
    this.scheduled = null;
    this.holdLoop = null;
    this._emit('transport', { playing: false });
  }

  seek(pos) {
    if (!this.loaded) return;
    const p = clamp(Number(pos) || 0, 0, this.duration);
    if (!this.playing) {
      this.pausedPos = p;
      if (this.loop && (p < this.loop.start || p > this.loop.end)) this.loop = null;
      this.scheduled = null;
      this.holdLoop = null;
      this._emit('position', { position: p });
      return;
    }
    this.holdLoop = null;
    let loop = this.scheduled ? this.scheduled.loop : this.loop;
    if (loop && (p < loop.start || p > loop.end)) loop = null;
    this._hardRestart(this.ctx.currentTime + 0.03, p, loop);
    this._emit('position', { position: p });
  }

  restart() { this.seek(0); }

  _nextQuantized(currentPos, gridBeats, minLead = 0.04) {
    const now = this.ctx.currentTime;
    const rate = this._nativeRate();
    const dir = this.reverse ? -1 : 1;
    if (!gridBeats || gridBeats <= 0) {
      return { when: now + minLead, targetPos: currentPos + dir * rate * minLead * 0.98 };
    }
    const step = gridBeats * (60 / this.bpm);
    let k, target;
    if (dir > 0) {
      k = Math.ceil((currentPos - this.beatOffset) / step - 1e-7);
      target = this.beatOffset + k * step;
      let delay = (target - currentPos) / rate;
      if (delay < minLead) { k++; target = this.beatOffset + k * step; }
      return { when: now + Math.max(minLead, (target - currentPos) / rate), targetPos: target };
    }
    k = Math.floor((currentPos - this.beatOffset) / step + 1e-7);
    target = this.beatOffset + k * step;
    let delay = (currentPos - target) / rate;
    if (delay < minLead) { k--; target = this.beatOffset + k * step; }
    return { when: now + Math.max(minLead, (currentPos - target) / rate), targetPos: target };
  }

  async startLoopBeats(lengthBeats, opts = {}) {
    if (!this.loaded) return;
    await this.ensureRunning();
    const hold = Boolean(opts.hold);
    let lenSec = Math.max(0.04, Number(lengthBeats) * (60 / this.bpm));
    if (lenSec > this.duration) lenSec = this.duration;
    if (lenSec < 0.04) return;
    const now = this.ctx.currentTime;
    const paused = !this.playing;
    const basePos = paused ? this.pausedPos : this.getSourcePos();
    const previousLoop = this.getLoop();
    const q = paused ? { when: now + 0.04, targetPos: basePos } : this._nextQuantized(basePos, this.quantize, 0.04);
    let region;
    let when = q.when;
    if (!this.reverse) {
      let start = q.targetPos;
      let end = start + lenSec;
      if (end > this.duration) {
        start = Math.max(0, this.duration - lenSec);
        end = this.duration;
        when = now + 0.04;
      }
      region = { start, end };
    } else {
      let end = q.targetPos;
      let start = end - lenSec;
      if (start < 0) {
        start = 0; end = lenSec;
        when = now + 0.04;
      }
      region = { start, end };
    }
    this.holdLoop = hold ? { region, previousLoop, lengthSec: lenSec } : null;
    if (paused) {
      this.playing = true;
      this._hardRestart(now + 0.045, this.reverse ? region.end : region.start, region);
      this._emit('transport', { playing: true });
    } else {
      this._scheduleRestart(when, this.reverse ? region.end : region.start, region);
    }
    this._emit('loop', { loop: region, hold });
  }

  async activateLoopRegion(start, end, opts = {}) {
    if (!this.loaded) return;
    const a = clamp(Number(start) || 0, 0, this.duration);
    const b = clamp(Number(end) || 0, 0, this.duration);
    if (b - a < 0.05) return;
    const region = { start: a, end: b };
    const playIfPaused = Boolean(opts.playIfPaused);
    this.holdLoop = null;
    if (!this.playing) {
      await this.ensureRunning();
      this.loop = region;
      this.scheduled = null;
      this.pausedPos = this.reverse ? b : a;
      this.anchorPos = this.pausedPos;
      if (playIfPaused) {
        this.playing = true;
        this._hardRestart(this.ctx.currentTime + 0.045, this.pausedPos, region);
        this._emit('transport', { playing: true });
      }
      this._emit('loop', { loop: region, hold: false });
      return;
    }
    const basePos = this.getSourcePos();
    const q = this._nextQuantized(basePos, opts.quantizeBeats ?? this.quantize, 0.04);
    this._scheduleRestart(q.when, this.reverse ? b : a, region);
    this._emit('loop', { loop: region, hold: false });
  }

  _scheduleLoopExit(loopAfter) {
    if (!this.loaded) return;
    if (!this.playing) {
      this.loop = loopAfter || null;
      this.scheduled = null;
      if (this.loop) this.pausedPos = this.reverse ? this.loop.end : this.loop.start;
      this._emit('loop', { loop: this.loop, hold: false });
      return;
    }
    const now = this.ctx.currentTime;
    const displayed = this.getLoop();
    if (!displayed) return;

    // The loop was requested but the quantized boundary has not arrived yet.
    if (this.scheduled && this.scheduled.loop === displayed && this.scheduled.when > now + 0.006) {
      if (loopAfter) {
        const pos = this.reverse ? loopAfter.end : loopAfter.start;
        this._hardRestart(now + 0.03, pos, loopAfter);
      } else {
        const pos = this.getSourcePos();
        this._hardRestart(now + 0.03, pos, null);
      }
      this._emit('loop', { loop: loopAfter || null, hold: false });
      return;
    }

    this._commitScheduled();
    const activeLoop = this.loop;
    if (!activeLoop) {
      if (loopAfter) this._scheduleRestart(now + 0.03, this.reverse ? loopAfter.end : loopAfter.start, loopAfter);
      return;
    }
    const pos = this.getSourcePos();
    const rate = this._nativeRate();
    const inside = pos >= activeLoop.start - 0.02 && pos <= activeLoop.end + 0.02;
    let when;
    let exitPos;
    if (this.reverse) {
      when = now + Math.max(0.022, (pos - activeLoop.start) / rate + 0.008);
      exitPos = activeLoop.start;
    } else {
      when = now + Math.max(0.022, (activeLoop.end - pos) / rate + 0.008);
      exitPos = activeLoop.end;
    }
    let targetPos = exitPos;
    let targetLoop = null;
    if (loopAfter) {
      targetPos = this.reverse ? loopAfter.end : loopAfter.start;
      targetLoop = loopAfter;
    }
    if (!inside) {
      when = now + 0.03;
      if (!loopAfter) targetPos = pos;
    }
    this._scheduleRestart(when, targetPos, targetLoop);
    this._emit('loop', { loop: loopAfter || null, hold: false });
  }

  clearLoop() {
    this.holdLoop = null;
    this._scheduleLoopExit(null);
  }

  exitHoldLoop() {
    if (!this.holdLoop) return;
    const h = this.holdLoop;
    this.holdLoop = null;
    if (!this.loaded || !this.playing) {
      this.loop = null;
      this._emit('loop', { loop: null, hold: false });
      return;
    }
    const now = this.ctx.currentTime;
    if (this.scheduled && this.scheduled.loop === h.region && this.scheduled.when > now + 0.006) {
      // Released before the quantized loop actually started.
      if (h.previousLoop) {
        const pos = this.reverse ? h.previousLoop.end : h.previousLoop.start;
        this._hardRestart(now + 0.03, pos, h.previousLoop);
      } else {
        const pos = this.getSourcePos();
        this._hardRestart(now + 0.03, pos, null);
      }
      this._emit('loop', { loop: h.previousLoop || null, hold: false });
      return;
    }
    this._scheduleLoopExit(h.previousLoop || null);
  }

  async triggerCue(pos, opts = {}) {
    if (!this.loaded) return;
    const p = clamp(Number(pos) || 0, 0, this.duration - 0.005);
    this.holdLoop = null;
    if (!this.playing) {
      await this.ensureRunning();
      this.playing = true;
      this.loop = null;
      this._hardRestart(this.ctx.currentTime + 0.04, p, null);
      this._emit('transport', { playing: true });
      this._emit('loop', { loop: null, hold: false });
      return;
    }
    const grid = opts.quantize ?? this.quantize;
    let when;
    if (grid > 0) when = this._nextQuantized(this.getSourcePos(), grid, 0.028).when;
    else when = this.ctx.currentTime + 0.022;
    this._scheduleRestart(when, p, null);
    this._emit('loop', { loop: null, hold: false });
  }

  async setReverse(flag) {
    if (!this.loaded) return this.reverse;
    const want = Boolean(flag);
    if (want === this.reverse) return this.reverse;
    if (want) {
      // Allocate reversed buffers up front so playback does not stall mid-switch.
      this.reversed = {};
      for (const key of STEM_KEYS) this.reversed[key] = reversedCopy(this.ctx, this.stems[key]);
    }
    const pos = this.playing ? this.getSourcePos() : this.pausedPos;
    const loop = this.getLoop();
    this.reverse = want;
    this.holdLoop = null;
    if (this.playing) {
      this._hardRestart(this.ctx.currentTime + 0.035, pos, loop);
    }
    this._emit('reverse', { reverse: this.reverse });
    return this.reverse;
  }

  toggleReverse() {
    return this.setReverse(!this.reverse);
  }

  captureSample(lengthBeats = 1) {
    if (!this.loaded) return null;
    const sr = this.ctx.sampleRate;
    let lengthSec = Math.max(0.04, Number(lengthBeats) * (60 / this.bpm));
    lengthSec = Math.min(lengthSec, this.duration);
    const len = Math.max(1, Math.floor(lengthSec * sr));
    const out = this.ctx.createBuffer(2, len, sr);
    const outL = out.getChannelData(0);
    const outR = out.getChannelData(1);
    const start = this.getSourcePos();
    const loop = this.getLoop();
    const loopLen = loop ? loop.end - loop.start : 0;
    const useLoop = loopLen > 0.01;
    const sources = STEM_KEYS.map((key) => ({
      key,
      buffer: this.stems[key],
      dataL: this.stems[key].getChannelData(0),
      dataR: this.stems[key].getChannelData(Math.min(1, this.stems[key].numberOfChannels - 1)),
      gain: this.faderGains[key]?.gain.value ?? 0
    }));
    const rateSrc = sources[0].buffer.sampleRate;
    const fade = Math.min(Math.floor(sr * 0.005), Math.floor(len / 8));
    let peak = 0;
    for (let i = 0; i < len; i++) {
      let srcPos = start + i / sr;
      if (useLoop) {
        srcPos = loop.start + mod(srcPos - loop.start, loopLen);
      } else if (srcPos >= this.duration) {
        srcPos = this.duration - 0.0001;
      }
      const idx = clamp(Math.floor(srcPos * rateSrc), 0, sources[0].dataL.length - 1);
      let l = 0, r = 0;
      for (const s of sources) {
        if (s.gain <= 0.0001) continue;
        l += s.dataL[idx] * s.gain;
        r += s.dataR[idx] * s.gain;
      }
      let fadeGain = 1;
      if (i < fade) fadeGain = i / fade;
      else if (i > len - 1 - fade) fadeGain = (len - 1 - i) / fade;
      l *= fadeGain; r *= fadeGain;
      outL[i] = l; outR[i] = r;
      const a = Math.max(Math.abs(l), Math.abs(r));
      if (a > peak) peak = a;
    }
    if (peak > 0.96) {
      const g = 0.96 / peak;
      for (let i = 0; i < len; i++) { outL[i] *= g; outR[i] *= g; }
    }
    return out;
  }

  async triggerSample(buffer, opts = {}) {
    if (!this.loaded || !buffer) return;
    await this.ensureRunning();
    const now = this.ctx.currentTime;
    let when;
    if (this.playing && (opts.quantize ?? this.quantize) > 0) {
      when = this._nextQuantized(this.getSourcePos(), opts.quantize ?? this.quantize, 0.02).when;
    } else {
      when = now + 0.02;
    }
    const src = this.ctx.createBufferSource();
    src.buffer = buffer;
    const g = this.ctx.createGain();
    g.gain.value = clamp(opts.gain ?? 0.92, 0, 1.2);
    src.connect(g);
    g.connect(this.samplerBus);
    src.start(when);
    return when;
  }

  _readAnalyser(analyser) {
    const buf = this._meterBuf;
    analyser.getFloatTimeDomainData(buf);
    let sum = 0;
    let peak = 0;
    for (let i = 0; i < buf.length; i++) {
      const v = buf[i];
      sum += v * v;
      const a = Math.abs(v);
      if (a > peak) peak = a;
    }
    const rms = Math.sqrt(sum / buf.length);
    return { rms, peak };
  }

  _level(value) {
    if (value <= 1e-7) return 0;
    return clamp((20 * Math.log10(value) + 54) / 54, 0, 1);
  }

  getMeters() {
    const out = { stems: {}, master: { level: 0, peakLevel: 0, rms: 0, peak: 0 }, limiterActive: false };
    if (!this.initialized || !this.masterAnalyser) return out;
    for (const key of STEM_KEYS) {
      const m = this._readAnalyser(this.stemAnalysers[key]);
      out.stems[key] = { level: this._level(m.rms), peakLevel: this._level(m.peak), rms: m.rms, peak: m.peak };
    }
    const master = this._readAnalyser(this.masterAnalyser);
    const now = this.ctx.currentTime;
    if (this.playing || master.peak > 0.01) {
      if (master.peak > 0.962) {
        this._autoSafety = Math.max(0.32, this._autoSafety * 0.9);
        this.safetyGain.gain.setTargetAtTime(this._autoSafety, now, 0.032);
        this._limiterHotUntil = now + 0.9;
        this._limiterLastAdjust = now;
      } else if (now > this._limiterHotUntil && this._autoSafety < 1 && master.peak < 0.84 && now - this._limiterLastAdjust > 0.4) {
        this._autoSafety = Math.min(1, this._autoSafety * 1.04);
        this.safetyGain.gain.setTargetAtTime(this._autoSafety, now, 0.24);
        this._limiterLastAdjust = now;
      }
      if (this._autoSafety > 0.985) this._autoSafety = 1;
    }
    const compActive = Number(this.compressor?.reduction || 0) < -0.8;
    out.master = {
      level: this._level(master.rms),
      peakLevel: this._level(master.peak),
      rms: master.rms,
      peak: master.peak
    };
    out.limiterActive = this._autoSafety < 0.995 || now < this._limiterHotUntil || compActive;
    return out;
  }

  /**
   * Render the current audible remix to WAV. Uses an OfflineAudioContext with
   * the same per-target FX racks, EQ, limiter target settings and current
   * fader/mute/solo levels. The bitcrusher uses its amplitude-quantizing
   * fallback offline; live playback uses the full bit + downsample worklet.
   */
  async exportWav(opts = {}) {
    if (!this.loaded) throw new Error('Load a song before exporting.');
    const AC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    if (!AC) throw new Error('Offline rendering is not supported in this browser.');
    const sr = this.ctx.sampleRate;
    const loop = this.getLoop();
    const repeats = loop ? Math.max(1, Math.min(16, Math.floor(opts.loopRepeats || 4))) : 1;
    const tempo = this.tempo;
    const keyLock = this.keyLockActive;
    const pitchRatio = this.pitchRatio();
    // Key-locked bounce: native rate controls tempo, then an offline granular
    // pitch shift removes the vinly-style pitch swing and adds the Pitch control.
    const nativeRate = keyLock ? tempo : tempo * pitchRatio;
    const pitchFactor = keyLock ? pitchRatio / tempo : 1;
    const startSec = loop ? loop.start : 0;
    const endSec = loop ? loop.end : this.duration;
    const segmentSec = Math.max(0.05, endSec - startSec);
    const segmentOutSec = segmentSec / nativeRate;
    const totalOutSec = loop ? segmentOutSec * repeats : segmentOutSec;
    if (totalOutSec > 600) throw new Error('This bounce is longer than 10 minutes. Shorten the loop or use Record live.');
    const frames = Math.max(1, Math.ceil(totalOutSec * sr));
    const offline = new AC(2, frames, sr);
    const impulse = createReverbImpulse(offline);
    const racks = {};
    for (const target of TARGETS) racks[target] = new EffectRack(offline, { useWorklet: false, impulse });
    const bounceBpm = this.bpm * nativeRate;
    const beatDur = 60 / Math.max(20, bounceBpm);
    for (const target of TARGETS) {
      const vals = this.racks[target].values;
      racks[target].setAll(vals, beatDur);
    }
    const masterSum = offline.createGain();
    const bufferCache = {};
    const getBounceBuffer = (key) => {
      if (bufferCache[key]) return bufferCache[key];
      let buf = this.stems[key];
      if (this.reverse) buf = reversedCopy(offline, buf);
      bufferCache[key] = buf;
      return buf;
    };
    for (const key of STEM_KEYS) {
      const gain = offline.createGain();
      gain.gain.value = this.faderGains[key]?.gain.value ?? 0;
      const buf = getBounceBuffer(key);
      if (loop) {
        for (let r = 0; r < repeats; r++) {
          const when = r * segmentOutSec;
          const src = offline.createBufferSource();
          src.buffer = buf;
          src.playbackRate.value = nativeRate;
          src.connect(gain);
          const offset = this.reverse ? buf.duration - endSec : startSec;
          src.start(when, clamp(offset, 0, Math.max(0, buf.duration - 0.001)));
          src.stop(when + segmentOutSec);
        }
      } else {
        const src = offline.createBufferSource();
        src.buffer = buf;
        src.playbackRate.value = nativeRate;
        src.connect(gain);
        const offset = this.reverse ? Math.max(0, buf.duration - segmentSec) : 0;
        src.start(0, clamp(offset, 0, Math.max(0, buf.duration - 0.001)));
        src.stop(totalOutSec + 0.02);
      }
      gain.connect(racks[key].input);
      racks[key].output.connect(masterSum);
    }
    masterSum.connect(racks.mix.input);

    const low = offline.createBiquadFilter();
    low.type = 'lowshelf'; low.frequency.value = 100; low.gain.value = this.masterLow.gain.value;
    const mid = offline.createBiquadFilter();
    mid.type = 'peaking'; mid.frequency.value = 1000; mid.Q.value = 0.85; mid.gain.value = this.masterMid.gain.value;
    const high = offline.createBiquadFilter();
    high.type = 'highshelf'; high.frequency.value = 8000; high.gain.value = this.masterHigh.gain.value;
    const comp = offline.createDynamicsCompressor();
    comp.threshold.value = this.compressor.threshold.value;
    comp.knee.value = this.compressor.knee.value;
    comp.ratio.value = this.compressor.ratio.value;
    comp.attack.value = this.compressor.attack.value;
    comp.release.value = this.compressor.release.value;
    const master = offline.createGain();
    master.gain.value = this.masterGain.gain.value;

    racks.mix.output.connect(low);
    low.connect(mid); mid.connect(high); high.connect(comp); comp.connect(master); master.connect(offline.destination);

    let rendered = await offline.startRendering();
    if (Math.abs(pitchFactor - 1) > 0.0007) {
      rendered = offlinePitchShift(rendered, pitchFactor, offline);
    }
    normalizeBuffer(rendered, 0.98);
    applyEdgeFades(rendered, 0.004);
    const blob = audioBufferToWavBlob(rendered);
    return { blob, duration: rendered.duration, looped: Boolean(loop), repeats };
  }
}
