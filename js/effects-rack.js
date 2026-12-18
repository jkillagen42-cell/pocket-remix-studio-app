/** Shared FX rack graph + metadata. Used by the live engine and offline WAV bounce. */
import { clamp } from './ui-utils.js';

export const EFFECTS = [
  { id: 'reverb', name: 'Reverb', color: '#a07bff', hint: 'Hall · 1.8 s tail' },
  { id: 'echo', name: 'Echo', color: '#ff4d8d', hint: 'Dotted 1/8 · dark' },
  { id: 'delay', name: 'Delay', color: '#39d5f2', hint: '1 beat · clean' },
  { id: 'lowpass', name: 'Low-pass', color: '#4d8bff', hint: '20 kHz → 240 Hz' },
  { id: 'highpass', name: 'High-pass', color: '#2ee6b6', hint: '20 Hz → 6 kHz' },
  { id: 'distortion', name: 'Distortion', color: '#ff7b54', hint: 'Soft-clip drive' },
  { id: 'bassboost', name: 'Bass Boost', color: '#ffb020', hint: '+18 dB @ 80 Hz' },
  { id: 'flanger', name: 'Flanger', color: '#ff5ac8', hint: 'Swept short delay' },
  { id: 'bitcrusher', name: 'Bitcrusher', color: '#8fa3ff', hint: '3–16 bit + downsample' },
  { id: 'vinyl', name: 'Vinyl', color: '#e8c078', hint: 'Warmth + crackle' }
];
export const EFFECT_IDS = EFFECTS.map((e) => e.id);

export function defaultRackValues() {
  const r = {};
  for (const id of EFFECT_IDS) r[id] = 0;
  return r;
}

/** A short stereo plate-ish impulse response. */
export function createReverbImpulse(ctx, seconds = 1.8, decay = 2.8) {
  const sr = ctx.sampleRate;
  const len = Math.max(1, Math.floor(sr * seconds));
  const buf = ctx.createBuffer(2, len, sr);
  let seed = 0x51f15e;
  const rnd = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
    return ((seed >>> 8) & 0xffffff) / 0x7fffff - 1;
  };
  for (let c = 0; c < 2; c++) {
    const data = buf.getChannelData(c);
    let lp = 0;
    for (let i = 0; i < len; i++) {
      const t = i / len;
      const env = Math.pow(1 - t, decay) * (i < sr * 0.012 ? i / (sr * 0.012) : 1);
      const n = rnd();
      // Gently low-pass the tail so it sounds like a dark hall rather than white hiss.
      const coeff = 0.24 + 0.58 * t;
      lp += coeff * (n - lp);
      data[i] = lp * env * 0.9;
    }
  }
  return buf;
}

function makeDistCurve(amount) {
  const n = 1024;
  const curve = new Float32Array(n);
  const k = 0.6 + amount * 46;
  const norm = Math.tanh(k);
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1;
    curve[i] = Math.tanh(k * x) / norm;
  }
  return curve;
}

function makeQuantCurve(amount) {
  const n = 1024;
  const bits = 16 - amount * 12;
  const levels = Math.pow(2, Math.max(1, bits - 1));
  const curve = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1;
    curve[i] = Math.round(x * levels) / levels;
  }
  return curve;
}

function makeCrackleBuffer(ctx) {
  const sr = ctx.sampleRate;
  const seconds = 1.7;
  const len = Math.floor(sr * seconds);
  const buf = ctx.createBuffer(1, len, sr);
  const data = buf.getChannelData(0);
  let seed = 0x0c0ffee;
  const rnd = () => {
    seed = (Math.imul(seed, 1103515245) + 12345) | 0;
    return ((seed >>> 8) & 0xffffff) / 0x7fffff - 1;
  };
  // Sparse pops, lightly filtered; loops cleanly enough at low gain.
  for (let i = 0; i < len; i++) {
    if (rnd() > 0.9982) {
      const amp = (rnd() * 0.5 + 0.5) * 0.9;
      const width = 4 + Math.floor(Math.abs(rnd()) * 18);
      for (let k = 0; k < width && i + k < len; k++) {
        const t = k / width;
        data[i + k] += amp * (k === 0 ? 1 : (rnd() * 0.35)) * Math.pow(1 - t, 2.5);
      }
    } else {
      data[i] += rnd() * 0.018;
    }
  }
  const fade = Math.floor(sr * 0.03);
  for (let i = 0; i < fade; i++) {
    const g = i / fade;
    data[i] *= g;
    data[len - 1 - i] *= g;
  }
  return buf;
}

export class EffectRack {
  /**
   * @param {BaseAudioContext} ctx
   * @param {{useWorklet?: boolean, impulse?: AudioBuffer}} opts
   */
  constructor(ctx, opts = {}) {
    this.ctx = ctx;
    this.input = ctx.createGain();
    this.output = ctx.createGain();
    this.input.gain.value = 1;
    this.output.gain.value = 1;
    this.values = defaultRackValues();
    this.nodes = {};
    this.beatDur = 0.5;
    this._build(Boolean(opts.useWorklet), opts.impulse || createReverbImpulse(ctx));
  }

  _build(useWorklet, impulse) {
    const ctx = this.ctx;
    let cursor = this.input;

    // ---------- Always-on series filters (transparent at zero) ----------
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass'; lp.frequency.value = 20000; lp.Q.value = 0.7;
    const hp = ctx.createBiquadFilter();
    hp.type = 'highpass'; hp.frequency.value = 20; hp.Q.value = 0.7;
    const bass = ctx.createBiquadFilter();
    bass.type = 'lowshelf'; bass.frequency.value = 80; bass.gain.value = 0;
    cursor.connect(lp); lp.connect(hp); hp.connect(bass); cursor = bass;
    this.nodes.lowpass = { filter: lp };
    this.nodes.highpass = { filter: hp };
    this.nodes.bassboost = { filter: bass };

    const parallel = (id, build) => {
      const dry = ctx.createGain();
      const wet = ctx.createGain();
      const out = ctx.createGain();
      dry.gain.value = 1; wet.gain.value = 0; out.gain.value = 1;
      cursor.connect(dry); dry.connect(out);
      cursor.connect(wet);
      const extras = build(wet, out) || {};
      cursor = out;
      this.nodes[id] = { dry, wet, out, ...extras };
      return this.nodes[id];
    };

    // ---------- Distortion ----------
    parallel('distortion', (wet, out) => {
      const shaper = ctx.createWaveShaper();
      shaper.curve = makeDistCurve(0);
      shaper.oversample = '2x';
      wet.connect(shaper); shaper.connect(out);
      return { shaper };
    });

    // ---------- Bitcrusher ----------
    parallel('bitcrusher', (wet, out) => {
      let node;
      let isWorklet = false;
      if (useWorklet && typeof AudioWorkletNode !== 'undefined') {
        try {
          node = new AudioWorkletNode(ctx, 'bitcrusher', {
            numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2]
          });
          isWorklet = true;
        } catch (_) { node = null; }
      }
      if (!node) {
        node = ctx.createWaveShaper();
        node.curve = makeQuantCurve(0);
        node.oversample = 'none';
      }
      wet.connect(node); node.connect(out);
      return { node, isWorklet };
    });

    // ---------- Flanger ----------
    parallel('flanger', (wet, out) => {
      const delay = ctx.createDelay(0.05);
      delay.delayTime.value = 0.004;
      const feedback = ctx.createGain();
      feedback.gain.value = 0;
      const lfo = ctx.createOscillator();
      lfo.type = 'sine'; lfo.frequency.value = 0.22;
      const lfoDepth = ctx.createGain();
      lfoDepth.gain.value = 0.0014;
      lfo.connect(lfoDepth); lfoDepth.connect(delay.delayTime);
      wet.connect(delay); delay.connect(out);
      delay.connect(feedback); feedback.connect(delay);
      try { lfo.start(); } catch (_) { /* already started */ }
      return { delay, feedback, lfo, lfoDepth };
    });

    // ---------- Echo (dotted 1/8, dark feedback) ----------
    parallel('echo', (wet, out) => {
      const delay = ctx.createDelay(3.0);
      delay.delayTime.value = 0.45;
      const feedback = ctx.createGain();
      feedback.gain.value = 0;
      const tone = ctx.createBiquadFilter();
      tone.type = 'lowpass'; tone.frequency.value = 2400; tone.Q.value = 0.5;
      wet.connect(delay); delay.connect(out);
      delay.connect(tone); tone.connect(feedback); feedback.connect(delay);
      return { delay, feedback, tone };
    });

    // ---------- Clean delay (1 beat) ----------
    parallel('delay', (wet, out) => {
      const delay = ctx.createDelay(3.2);
      delay.delayTime.value = 0.6;
      const feedback = ctx.createGain();
      feedback.gain.value = 0;
      wet.connect(delay); delay.connect(out);
      delay.connect(feedback); feedback.connect(delay);
      return { delay, feedback };
    });

    // ---------- Reverb ----------
    parallel('reverb', (wet, out) => {
      const convolver = ctx.createConvolver();
      convolver.normalize = true;
      convolver.buffer = impulse;
      wet.connect(convolver); convolver.connect(out);
      this._reverbConnected = true;
      return { convolver };
    });

    // ---------- Vinyl (low-pass + high-pass + crackle) ----------
    parallel('vinyl', (wet, out) => {
      const vhp = ctx.createBiquadFilter();
      vhp.type = 'highpass'; vhp.frequency.value = 20; vhp.Q.value = 0.5;
      const vlp = ctx.createBiquadFilter();
      vlp.type = 'lowpass'; vlp.frequency.value = 20000; vlp.Q.value = 0.6;
      wet.connect(vhp); vhp.connect(vlp); vlp.connect(out);
      const crackle = ctx.createBufferSource();
      crackle.buffer = makeCrackleBuffer(ctx);
      crackle.loop = true;
      const crackleGain = ctx.createGain();
      crackleGain.gain.value = 0;
      crackle.connect(crackleGain); crackleGain.connect(out);
      try { crackle.start(); } catch (_) { /* already started */ }
      return { vhp, vlp, crackle, crackleGain };
    });

    cursor.connect(this.output);
  }

  _crossfade(stage, amount) {
    const a = clamp(amount, 0, 1);
    stage.dry.gain.value = Math.cos(a * Math.PI * 0.5);
    stage.wet.gain.value = Math.sin(a * Math.PI * 0.5);
  }

  /** Set one effect amount (0..1). beatDur is the current OUTPUT beat duration in seconds. */
  setValue(effect, amount, beatDur = this.beatDur) {
    amount = clamp(Number(amount) || 0, 0, 1);
    this.values[effect] = amount;
    this.beatDur = Math.min(2.5, Math.max(0.06, beatDur || 0.5));
    const stage = this.nodes[effect];
    if (!stage) return;

    switch (effect) {
      case 'reverb': {
        // Avoid running the (relatively expensive) convolver when fully dry.
        if (amount <= 0.001) {
          if (this._reverbConnected) {
            try { stage.wet.disconnect(stage.convolver); } catch (_) { /* already disconnected */ }
            this._reverbConnected = false;
          }
        } else if (!this._reverbConnected) {
          try { stage.wet.connect(stage.convolver); } catch (_) { /* already connected */ }
          this._reverbConnected = true;
        }
        this._crossfade(stage, amount * 0.9);
        break;
      }
      case 'echo': {
        this._crossfade(stage, amount);
        const t = clamp(this.beatDur * 0.75, 0.07, 2.8);
        stage.delay.delayTime.value = t;
        stage.feedback.gain.value = amount * 0.56;
        stage.tone.frequency.value = 3000 - amount * 1000;
        break;
      }
      case 'delay': {
        this._crossfade(stage, amount);
        stage.delay.delayTime.value = clamp(this.beatDur, 0.08, 3.0);
        stage.feedback.gain.value = amount * 0.48;
        break;
      }
      case 'lowpass': {
        const cutoff = amount <= 0.001 ? 20000 : 20000 * Math.pow(240 / 20000, amount);
        stage.filter.frequency.value = cutoff;
        stage.filter.Q.value = 0.7 + amount * 2.1;
        break;
      }
      case 'highpass': {
        const cutoff = amount <= 0.001 ? 20 : 20 * Math.pow(6000 / 20, amount);
        stage.filter.frequency.value = cutoff;
        stage.filter.Q.value = 0.7 + amount * 1.6;
        break;
      }
      case 'bassboost': {
        stage.filter.gain.value = amount * 18;
        break;
      }
      case 'distortion': {
        this._crossfade(stage, amount);
        stage.shaper.curve = makeDistCurve(amount);
        break;
      }
      case 'bitcrusher': {
        this._crossfade(stage, amount);
        if (stage.isWorklet) {
          const bits = 16 - amount * 13;
          const reduction = 1 + amount * 27;
          const bp = stage.node.parameters.get('bits');
          const rp = stage.node.parameters.get('reduction');
          if (bp) bp.value = bits;
          if (rp) rp.value = reduction;
        } else {
          stage.node.curve = makeQuantCurve(amount);
        }
        break;
      }
      case 'flanger': {
        this._crossfade(stage, amount);
        stage.feedback.gain.value = amount * 0.62;
        stage.lfoDepth.gain.value = 0.0009 + amount * 0.0032;
        break;
      }
      case 'vinyl': {
        this._crossfade(stage, amount);
        stage.vlp.frequency.value = 20000 * Math.pow(1500 / 20000, amount);
        stage.vhp.frequency.value = 20 * Math.pow(180 / 20, amount);
        stage.crackleGain.gain.value = amount * 0.22;
        break;
      }
      default:
        break;
    }
  }

  setAll(values, beatDur = this.beatDur) {
    for (const id of EFFECT_IDS) this.setValue(id, values?.[id] ?? 0, beatDur);
  }

  /** Update tempo-synced delay times when BPM/tempo changes. */
  updateTiming(beatDur) {
    this.beatDur = Math.min(2.5, Math.max(0.06, beatDur || 0.5));
    if (this.nodes.echo) this.nodes.echo.delay.delayTime.value = clamp(this.beatDur * 0.75, 0.07, 2.8);
    if (this.nodes.delay) this.nodes.delay.delay.delayTime.value = clamp(this.beatDur, 0.08, 3.0);
  }
}
