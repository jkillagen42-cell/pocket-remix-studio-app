/**
 * Original, procedurally synthesized 4-stem demo song ("Neon Nights").
 * 100 BPM, 8 bars (32 beats, 19.2 s), loop-friendly. All audio is generated
 * locally in JS so the studio is immediately playable with zero network/files.
 */
const BPM = 100;
const BEAT = 60 / BPM;
const BARS = 8;
const TOTAL_BEATS = BARS * 4;
const DURATION = TOTAL_BEATS * BEAT;

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const midi = (m) => 440 * Math.pow(2, (m - 69) / 12);

const PROGRESSION = [
  { root: 45, chord: [57, 60, 64] }, // A minor (A3 C4 E4)
  { root: 41, chord: [53, 57, 60] }, // F major (F3 A3 C4)
  { root: 48, chord: [48, 52, 55] }, // C major (C3 E3 G3 -> voiced higher below)
  { root: 43, chord: [55, 59, 62] }  // G major (G3 B3 D4)
];
PROGRESSION[2].chord = [55, 60, 64]; // C major voiced G3 C4 E4

const VOCAL_NOTES = [
  [69, 0, 1.5], [72, 1.5, 0.5], [76, 2, 1], [74, 3, 1],
  [72, 4, 1.5], [69, 5.5, 0.5], [72, 6, 1], [69, 7, 1],
  [67, 8, 1.5], [72, 9.5, 0.5], [76, 10, 1], [79, 11, 1],
  [78, 12, 1.5], [74, 13.5, 0.5], [71, 14, 1], [74, 15, 1],
  [76, 16, 1], [76, 17, 0.5], [74, 17.5, 0.5], [72, 18, 1], [69, 19, 1],
  [72, 20, 1], [69, 21, 0.5], [71, 21.5, 0.5], [72, 22, 1], [76, 23, 1],
  [74, 24, 1.5], [76, 25.5, 0.5], [79, 26, 1], [76, 27, 1],
  [74, 28, 2], [71, 30, 1], [74, 31, 1]
];

function addKick(L, R, sr, t0, gain) {
  const start = Math.floor(t0 * sr);
  const len = Math.floor(0.42 * sr);
  let phase = 0;
  for (let i = 0; i < len && start + i < L.length; i++) {
    const t = i / sr;
    const f = 45 + 105 * Math.exp(-t / 0.028);
    phase += (2 * Math.PI * f) / sr;
    const env = Math.exp(-t / 0.14) * (1 - Math.exp(-t / 0.002));
    const click = Math.exp(-t / 0.004) * 0.12 * Math.sin(2 * Math.PI * 1800 * t);
    const s = (Math.sin(phase) * env + click) * gain;
    L[start + i] += s; R[start + i] += s;
  }
}

function addSnare(L, R, sr, t0, gain, rnd) {
  const start = Math.floor(t0 * sr);
  const len = Math.floor(0.3 * sr);
  let lpL = 0, lpR = 0, prevL = 0, prevR = 0;
  for (let i = 0; i < len && start + i < L.length; i++) {
    const t = i / sr;
    const nL = rnd() * 2 - 1, nR = rnd() * 2 - 1;
    // High-passed noise (two cascaded first-order differences).
    const hpL = nL - prevL; prevL = nL;
    const hpR = nR - prevR; prevR = nR;
    lpL += 0.55 * (hpL - lpL); lpR += 0.55 * (hpR - lpR);
    const envNoise = Math.exp(-t / 0.085);
    const tone = Math.sin(2 * Math.PI * (185 - 50 * t) * t) * Math.exp(-t / 0.045) * 0.55;
    const sL = (lpL * envNoise * 0.85 + tone) * gain;
    const sR = (lpR * envNoise * 0.85 + tone) * gain;
    L[start + i] += sL; R[start + i] += sR;
  }
}

function addHat(L, R, sr, t0, gain, open, rnd) {
  const start = Math.floor(t0 * sr);
  const decay = open ? 0.16 : 0.025;
  const len = Math.floor((open ? 0.42 : 0.09) * sr);
  let prev = 0, hp = 0;
  const pan = open ? 0.58 : 0.62;
  for (let i = 0; i < len && start + i < L.length; i++) {
    const t = i / sr;
    const n = rnd() * 2 - 1;
    const h = n - prev; prev = n;
    hp += 0.75 * (h - hp);
    const s = hp * Math.exp(-t / decay) * gain;
    L[start + i] += s * (1 - pan * 0.35);
    R[start + i] += s * (1 + pan * 0.35) * 0.92;
  }
}

function addBassNote(L, R, sr, t0, dur, freq, gain) {
  const start = Math.floor(t0 * sr);
  const len = Math.floor((dur + 0.12) * sr);
  let phase = 0, lp = 0;
  for (let i = 0; i < len && start + i < L.length; i++) {
    const t = i / sr;
    phase += freq / sr; if (phase >= 1) phase -= 1;
    const attack = Math.min(1, t / 0.008);
    const release = t < dur ? 1 : Math.max(0, 1 - (t - dur) / 0.12);
    const env = attack * release * (0.55 + 0.45 * Math.exp(-t / 0.18));
    const saw = 2 * phase - 1;
    const sq = phase < 0.5 ? 1 : -1;
    const sub = Math.sin(2 * Math.PI * phase);
    const raw = 0.55 * sub + 0.28 * saw + 0.12 * sq;
    lp += 0.085 * (raw - lp);
    const s = lp * env * gain;
    L[start + i] += s; R[start + i] += s;
  }
}

function addPadChord(L, R, sr, t0, dur, notes, gain) {
  const start = Math.floor(t0 * sr);
  const len = Math.floor((dur + 0.35) * sr);
  const voices = [];
  for (let n = 0; n < notes.length; n++) {
    const f = midi(notes[n]);
    voices.push({ f, detune: 1 + (n - 1) * 0.0018, pan: (n - 1) * 0.34, phase: 0.1 * n });
    voices.push({ f: f * 1.004, detune: 1.002, pan: -(n - 1) * 0.28, phase: 0.37 * n });
  }
  for (let i = 0; i < len && start + i < L.length; i++) {
    const t = i / sr;
    const attack = Math.min(1, t / 0.28);
    const release = t < dur ? 1 : Math.max(0, 1 - (t - dur) / 0.35);
    const env = attack * release;
    const swell = 0.85 + 0.15 * Math.sin(2 * Math.PI * 0.35 * (t0 + t));
    let sL = 0, sR = 0;
    for (const v of voices) {
      v.phase += (v.f * v.detune) / sr; if (v.phase >= 1) v.phase -= 1;
      const p = v.phase;
      const tri = 1 - 4 * Math.abs(p - 0.5);
      const saw = 2 * p - 1;
      const val = (0.62 * tri + 0.22 * saw) * env * swell;
      sL += val * (1 - Math.max(0, v.pan) * 0.65);
      sR += val * (1 + Math.min(0, v.pan) * 0.65);
    }
    const g = gain / voices.length;
    L[start + i] += sL * g; R[start + i] += sR * g;
  }
}

function addArpNote(L, R, sr, t0, dur, midiNote, gain, pan) {
  const start = Math.floor(t0 * sr);
  const len = Math.floor((dur + 0.25) * sr);
  const f = midi(midiNote);
  let phase = 0;
  for (let i = 0; i < len && start + i < L.length; i++) {
    const t = i / sr;
    phase += f / sr; if (phase >= 1) phase -= 1;
    const env = Math.min(1, t / 0.004) * Math.exp(-t / (dur * 0.55));
    const s = (Math.sin(2 * Math.PI * phase) * 0.7 + (2 * phase - 1) * 0.22) * env * gain;
    L[start + i] += s * (1 - pan * 0.65);
    R[start + i] += s * (1 + pan * 0.65);
  }
}

function formantGain(freq) {
  // "Ah" vowel-like formant shape: 800 / 1200 / 2800 Hz.
  let g = 0;
  g += Math.exp(-Math.pow((freq - 800) / 150, 2)) * 1.0;
  g += Math.exp(-Math.pow((freq - 1200) / 190, 2)) * 0.55;
  g += Math.exp(-Math.pow((freq - 2800) / 300, 2)) * 0.28;
  return g;
}

function addVocalNote(L, R, sr, t0, dur, midiNote, gain, rnd, vowelShift = 1) {
  const start = Math.floor(t0 * sr);
  const len = Math.floor((dur + 0.11) * sr);
  const f0 = midi(midiNote);
  const harmonics = 18;
  const weights = new Float32Array(harmonics + 1);
  for (let h = 1; h <= harmonics; h++) {
    const fh = f0 * h;
    weights[h] = (0.16 / Math.pow(h, 0.72)) + formantGain(fh * vowelShift) * 0.42;
  }
  const phases = new Float32Array(harmonics + 1);
  const vibRate = 5.2 + rnd() * 0.5;
  const vibDepth = 0.0065;
  let vibratoPhase = 0;
  for (let i = 0; i < len && start + i < L.length; i++) {
    const t = i / sr;
    vibratoPhase += vibRate / sr;
    const f = f0 * (1 + vibDepth * Math.sin(2 * Math.PI * vibratoPhase));
    const attack = Math.min(1, t / 0.035);
    const release = t < dur ? 1 : Math.max(0, 1 - (t - dur) / 0.11);
    const env = attack * release * (0.86 + 0.14 * Math.exp(-t / 0.3));
    let s = 0;
    for (let h = 1; h <= harmonics; h++) {
      phases[h] += (f * h) / sr; if (phases[h] >= 1) phases[h] -= 1;
      s += Math.sin(2 * Math.PI * phases[h]) * weights[h];
    }
    s *= env * gain;
    const breath = (rnd() * 2 - 1) * 0.018 * env * gain;
    L[start + i] += s + breath;
    R[start + i] += s - breath;
  }
}

function makeStem(sr) {
  const len = Math.floor(DURATION * sr);
  return { L: new Float32Array(len), R: new Float32Array(len) };
}

function applyFadeEdges(L, R, sr, fadeSec = 0.02) {
  const n = Math.floor(fadeSec * sr);
  for (let i = 0; i < n && i < L.length; i++) {
    const g = i / n;
    L[i] *= g; R[i] *= g;
    const j = L.length - 1 - i;
    L[j] *= g; R[j] *= g;
  }
}

function toAudioBuffer(ctx, stem, mixPeak = 0.82, normalize = true) {
  const buf = ctx.createBuffer(2, stem.L.length, ctx.sampleRate);
  let peak = 0;
  for (let i = 0; i < stem.L.length; i++) {
    const a = Math.abs(stem.L[i]); if (a > peak) peak = a;
    const b = Math.abs(stem.R[i]); if (b > peak) peak = b;
  }
  const gain = normalize && peak > 1e-5 ? mixPeak / peak : 1;
  const l = buf.getChannelData(0), r = buf.getChannelData(1);
  for (let i = 0; i < l.length; i++) { l[i] = Math.max(-1, Math.min(1, stem.L[i] * gain)); r[i] = Math.max(-1, Math.min(1, stem.R[i] * gain)); }
  return buf;
}

export function createDemoSong(ctx) {
  const sr = ctx.sampleRate;
  const rnd = mulberry32(20260517);
  const drums = makeStem(sr);
  const bass = makeStem(sr);
  const other = makeStem(sr);
  const vocals = makeStem(sr);

  // ---------- Drums ----------
  const kickA = [0, 6, 10];
  const kickB = [0, 6, 10, 14];
  for (let bar = 0; bar < BARS; bar++) {
    const barStart = bar * 4 * BEAT;
    const kicks = bar % 4 === 3 ? kickB : kickA;
    for (const step of kicks) {
      addKick(drums.L, drums.R, sr, barStart + (step / 16) * 4 * BEAT, 0.95);
    }
    for (const step of [4, 12]) {
      addSnare(drums.L, drums.R, sr, barStart + (step / 16) * 4 * BEAT, 0.58, rnd);
    }
    for (let step = 0; step < 16; step += 2) {
      const open = bar % 2 === 1 && step === 14;
      addHat(drums.L, drums.R, sr, barStart + (step / 16) * 4 * BEAT, open ? 0.28 : (step % 4 === 0 ? 0.2 : 0.13), open, rnd);
      if (step % 4 === 3 && bar >= 2) addHat(drums.L, drums.R, sr, barStart + (step / 16) * 4 * BEAT, 0.065, false, rnd);
    }
    if (bar === BARS - 1) {
      for (let k = 0; k < 4; k++) addSnare(drums.L, drums.R, sr, barStart + 3.5 * BEAT + k * (BEAT / 8), 0.22, rnd);
    }
  }

  // ---------- Bass ----------
  const bassPattern = [0, 3, 6, 8, 11, 14];
  for (let bar = 0; bar < BARS; bar++) {
    const root = PROGRESSION[bar % 4].root - 12;
    const f = midi(root);
    const barStart = bar * 4 * BEAT;
    for (const step of bassPattern) {
      const durSteps = step === 0 || step === 8 ? 2.4 : 1.25;
      const t = barStart + (step / 16) * 4 * BEAT;
      const noteF = step === 11 ? f * Math.pow(2, 7 / 12) : f;
      addBassNote(bass.L, bass.R, sr, t, durSteps * (BEAT / 4), noteF, 0.72);
    }
  }

  // ---------- Other: pads + arp ----------
  for (let bar = 0; bar < BARS; bar++) {
    const { chord } = PROGRESSION[bar % 4];
    addPadChord(other.L, other.R, sr, bar * 4 * BEAT, 4 * BEAT - 0.08, chord, 0.6);
    const arpOrder = [0, 1, 2, 1, 0, 2, 1, 2];
    for (let step = 0; step < 8; step++) {
      if (bar === 0 && step < 2) continue;
      const note = chord[arpOrder[step]] + 12;
      addArpNote(other.L, other.R, sr, bar * 4 * BEAT + step * (BEAT / 2), BEAT / 2, note, 0.18, step % 2 ? 0.35 : -0.35);
    }
  }

  // ---------- Vocals: synthesized formant lead ----------
  for (let pass = 0; pass < 2; pass++) {
    for (const [note, beat, dur] of VOCAL_NOTES) {
      const beatPos = beat + pass * 16;
      if (beatPos >= TOTAL_BEATS) continue;
      const start = beatPos * BEAT;
      const d = Math.min(dur * BEAT * 0.92, DURATION - start);
      if (d <= 0.04) continue;
      addVocalNote(vocals.L, vocals.R, sr, start, d, note, 0.62, rnd, 1.0);
      // subtle lower harmony in the second half
      if (pass === 1 && dur >= 1) addVocalNote(vocals.L, vocals.R, sr, start + 0.01, d * 0.92, note - 12, 0.15, rnd, 0.94);
    }
  }

  applyFadeEdges(drums.L, drums.R, sr, 0.014);
  applyFadeEdges(bass.L, bass.R, sr, 0.02);
  applyFadeEdges(other.L, other.R, sr, 0.04);
  applyFadeEdges(vocals.L, vocals.R, sr, 0.025);

  return {
    title: 'Neon Nights (Original Demo)',
    bpm: BPM,
    beatOffset: 0,
    duration: DURATION,
    stems: {
      vocals: toAudioBuffer(ctx, vocals, 0.78),
      drums: toAudioBuffer(ctx, drums, 0.86),
      bass: toAudioBuffer(ctx, bass, 0.8),
      other: toAudioBuffer(ctx, other, 0.74)
    }
  };
}

export const DEMO_META = { title: 'Neon Nights (Original Demo)', bpm: BPM, beatOffset: 0, duration: DURATION };
