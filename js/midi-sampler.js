/**
 * Chromatic MIDI sampler / synth voice for the 25-note keyboard zone.
 * Uses the first captured sample when available, pitched relative to C4; otherwise
 * plays a small two-oscillator Web Audio voice. A voice limit and release paths
 * prevent stuck notes and runaway polyphony.
 */
export class MidiSampler {
  constructor(ctx, destination, opts = {}) {
    this.ctx = ctx;
    this.destination = destination;
    this.getSample = typeof opts.getSample === 'function' ? opts.getSample : () => null;
    this.rootNote = 60;
    this.bend = 0;
    this.vibrato = 0;
    this.maxVoices = Math.max(4, Math.min(24, Number(opts.maxVoices) || 12));
    this.voices = new Map(); // note -> { release, type, startedAt }
    this.gain = 0.85;
  }

  setGain(value) { this.gain = Math.max(0, Math.min(1.5, Number(value) || 0)); }

  setPitchBend(signed) {
    this.bend = Math.max(-1, Math.min(1, Number(signed) || 0));
    for (const voice of this.voices.values()) this._applyPitch(voice);
  }

  setVibrato(value) {
    this.vibrato = Math.max(0, Math.min(1, Number(value) || 0));
    for (const voice of this.voices.values()) this._applyVibrato(voice);
  }

  _applyPitch(voice) {
    if (!voice) return;
    const semis = this.bend * 2; // pitch-bend range ±2 semitones
    if (voice.type === 'sample') {
      try {
        voice.src.playbackRate.setTargetAtTime(voice.baseRate * Math.pow(2, semis / 12), this.ctx.currentTime, 0.008);
      } catch (_) { /* ignore */ }
    } else {
      try {
        for (const osc of voice.oscs) osc.detune.setTargetAtTime(semis * 100, this.ctx.currentTime, 0.008);
      } catch (_) { /* ignore */ }
    }
  }

  _applyVibrato(voice) {
    if (!voice || voice.type !== 'synth' || !voice.vibratoGain) return;
    try {
      voice.vibratoGain.gain.setTargetAtTime(this.vibrato * 38, this.ctx.currentTime, 0.015);
    } catch (_) { /* ignore */ }
  }

  trigger(note, velocity = 0.8, opts = {}) {
    if (!this.ctx || !this.destination) return false;
    note = Math.max(0, Math.min(127, Math.round(Number(note) || 60)));
    velocity = Math.max(0.01, Math.min(1, Number(velocity) || 0.8));
    if (this.voices.has(note)) this.release(note, true);
    if (this.voices.size >= this.maxVoices) {
      const oldest = this.voices.keys().next().value;
      this.release(oldest, true);
    }
    const sample = this.getSample();
    if (sample && typeof sample.getChannelData === 'function' && sample.duration > 0.04) {
      this._triggerSample(note, velocity, sample);
    } else {
      this._triggerSynth(note, velocity);
    }
    return true;
  }

  _triggerSample(note, velocity, sample) {
    const ctx = this.ctx;
    const src = ctx.createBufferSource();
    src.buffer = sample;
    const baseRate = Math.pow(2, (note - this.rootNote) / 12);
    src.playbackRate.value = baseRate * Math.pow(2, (this.bend * 2) / 12);
    const gain = ctx.createGain();
    const now = ctx.currentTime;
    const peak = Math.max(0.02, velocity * this.gain);
    gain.gain.setValueAtTime(0, now);
    gain.gain.linearRampToValueAtTime(peak, now + 0.004);
    src.connect(gain);
    gain.connect(this.destination);
    const voice = { type: 'sample', src, gain, baseRate, startedAt: now };
    this.voices.set(note, voice);
    src.onended = () => {
      const current = this.voices.get(note);
      if (current === voice) this.voices.delete(note);
      try { gain.disconnect(); } catch (_) { /* ignore */ }
    };
    try { src.start(now); } catch (err) {
      this.voices.delete(note);
      try { gain.disconnect(); } catch (_) { /* ignore */ }
    }
  }

  _triggerSynth(note, velocity) {
    const ctx = this.ctx;
    const now = ctx.currentTime;
    const hz = 440 * Math.pow(2, (note - 69) / 12);
    const out = ctx.createGain();
    const lowpass = ctx.createBiquadFilter();
    lowpass.type = 'lowpass';
    lowpass.frequency.value = Math.min(5200, Math.max(700, hz * 7.5));
    lowpass.Q.value = 0.7;

    const oscs = [];
    const oscA = ctx.createOscillator();
    oscA.type = 'triangle';
    oscA.frequency.value = hz;
    oscA.detune.value = this.bend * 200;
    const gainA = ctx.createGain(); gainA.gain.value = 0.62;
    oscA.connect(gainA); gainA.connect(lowpass); oscs.push(oscA);

    const oscB = ctx.createOscillator();
    oscB.type = 'sine';
    oscB.frequency.value = hz / 2;
    oscB.detune.value = this.bend * 200;
    const gainB = ctx.createGain(); gainB.gain.value = 0.3;
    oscB.connect(gainB); gainB.connect(lowpass); oscs.push(oscB);

    // A quiet upper harmonic gives the synth fallback more presence on small speakers.
    const oscC = ctx.createOscillator();
    oscC.type = 'sine';
    oscC.frequency.value = hz * 2;
    oscC.detune.value = this.bend * 200;
    const gainC = ctx.createGain(); gainC.gain.value = 0.08;
    oscC.connect(gainC); gainC.connect(lowpass); oscs.push(oscC);

    const vibrato = ctx.createOscillator();
    vibrato.type = 'sine'; vibrato.frequency.value = 5.4;
    const vibratoGain = ctx.createGain();
    vibratoGain.gain.value = this.vibrato * 38;
    vibrato.connect(vibratoGain);
    for (const osc of oscs) vibratoGain.connect(osc.detune);
    try { vibrato.start(now); } catch (_) { /* ignore */ }

    const peak = Math.max(0.02, velocity * this.gain * 0.5);
    out.gain.setValueAtTime(0, now);
    out.gain.linearRampToValueAtTime(peak, now + 0.007);
    out.gain.setTargetAtTime(peak * 0.72, now + 0.007, 0.11);
    lowpass.connect(out);
    out.connect(this.destination);
    for (const osc of oscs) { try { osc.start(now); } catch (_) { /* ignore */ } }

    const voice = { type: 'synth', oscs, out, vibrato, vibratoGain, baseHz: hz, startedAt: now };
    this.voices.set(note, voice);
    // If an onended event is available, it cleans up the voice after its release;
    // otherwise release() and releaseAll() clean up explicitly.
    oscs[0].onended = () => {
      const current = this.voices.get(note);
      if (current === voice) this.voices.delete(note);
      try { vibrato.stop(); } catch (_) { /* ignore */ }
      try { out.disconnect(); } catch (_) { /* ignore */ }
    };
  }

  release(note, fast = false) {
    const voice = this.voices.get(note);
    if (!voice) return false;
    this.voices.delete(note);
    const now = this.ctx.currentTime;
    const releaseTime = fast ? 0.025 : 0.16;
    if (voice.type === 'sample') {
      try {
        voice.gain.gain.cancelScheduledValues(now);
        voice.gain.gain.setValueAtTime(Math.max(0.0001, voice.gain.gain.value), now);
        voice.gain.gain.linearRampToValueAtTime(0, now + (fast ? 0.02 : 0.04));
        voice.src.stop(now + (fast ? 0.025 : 0.055));
      } catch (_) { /* already ended */ }
    } else {
      try {
        voice.out.gain.cancelScheduledValues(now);
        voice.out.gain.setValueAtTime(Math.max(0.0001, voice.out.gain.value), now);
        voice.out.gain.linearRampToValueAtTime(0, now + releaseTime);
        for (const osc of voice.oscs) osc.stop(now + releaseTime + 0.02);
        voice.vibrato.stop(now + releaseTime + 0.02);
      } catch (_) { /* already ended */ }
    }
    return true;
  }

  releaseAll() {
    const notes = Array.from(this.voices.keys());
    for (const note of notes) this.release(note, false);
    this.bend = 0;
    this.vibrato = 0;
    return notes;
  }

  get voiceCount() { return this.voices.size; }
}
