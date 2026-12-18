/**
 * Lightweight, dependency-free BPM + beat phase detector.
 * Energy-envelope onset strength -> autocorrelation with harmonic reinforcement
 * -> parabolic interpolation -> beat-phase search.
 */
export function detectBeat(audioBuffer) {
  const sr = audioBuffer.sampleRate;
  const duration = audioBuffer.duration;
  const maxSeconds = Math.min(duration, 120);
  const targetFps = 100;
  const hop = Math.max(128, Math.round(sr / targetFps));
  const fps = sr / hop;
  const frames = Math.floor((maxSeconds * sr) / hop);
  if (frames < 300) return { bpm: 120, offset: 0, confidence: 0 };

  const L = audioBuffer.getChannelData(0);
  const R = audioBuffer.numberOfChannels > 1 ? audioBuffer.getChannelData(1) : L;
  // Skip a long quiet lead-in a little when computing onset strength, but keep timing aligned to 0.
  const env = new Float32Array(frames);
  let prev = 0;
  for (let f = 0; f < frames; f++) {
    const start = f * hop;
    let sum = 0;
    for (let i = 0; i < hop; i++) {
      const m = (L[start + i] + R[start + i]) * 0.5;
      sum += m * m;
    }
    const energy = sum / hop;
    const logE = Math.log(energy + 1e-7);
    const diff = Math.max(0, logE - prev);
    prev = logE;
    env[f] = diff;
  }

  // Local mean subtraction (1 s window) to emphasize onsets.
  const win = Math.max(8, Math.round(fps));
  const onset = new Float32Array(frames);
  let running = 0;
  for (let f = 0; f < frames; f++) {
    running += env[f];
    if (f >= win) running -= env[f - win];
    const mean = running / Math.min(f + 1, win);
    onset[f] = Math.max(0, env[f] - mean * 0.92);
  }
  // Smooth and remove DC.
  let total = 0;
  for (let f = 0; f < frames; f++) total += onset[f];
  const avg = total / frames || 1e-9;
  let variance = 0;
  for (let f = 0; f < frames; f++) { onset[f] = Math.max(0, onset[f] - avg * 0.35); variance += onset[f] * onset[f]; }
  const norm = Math.sqrt(variance) || 1;
  for (let f = 0; f < frames; f++) onset[f] /= norm;

  const minBpm = 62;
  const maxBpm = 200;
  const minLag = Math.max(2, Math.floor((60 * fps) / maxBpm));
  const maxLag = Math.min(frames - 2, Math.ceil((60 * fps) / minBpm));
  const corr = new Float32Array(maxLag + 2);
  for (let lag = minLag - 1; lag <= maxLag + 1; lag++) {
    if (lag < 1) continue;
    let s = 0;
    const n = frames - lag;
    for (let i = 0; i < n; i += 2) s += onset[i + lag] * onset[i];
    corr[lag] = s / Math.max(1, n / 2);
  }

  let bestLag = 60 * fps / 120;
  let bestScore = -Infinity;
  const lagLo = Math.max(minLag, Math.floor((60 * fps) / 180));
  const lagHi = Math.min(maxLag, Math.ceil((60 * fps) / 68));
  for (let lag = lagLo; lag <= lagHi; lag++) {
    const bpm = 60 * fps / lag;
    // Harmonic reinforcement: true beat periods also correlate at 2x and 3x lags.
    let score = corr[lag] || 0;
    if (lag * 2 <= maxLag + 1) score += 0.45 * (corr[lag * 2] || 0);
    if (lag * 3 <= maxLag + 1) score += 0.2 * (corr[lag * 3] || 0);
    // Broad musical prior centered around 112 BPM.
    const oct = Math.log2(bpm / 112);
    score *= 1 + 0.28 * Math.exp(-(oct * oct) / (2 * 0.85 * 0.85));
    // Slight edge to tempos where the beat period is between 0.38 and 0.72 s.
    if (bpm >= 82 && bpm <= 158) score *= 1.05;
    if (score > bestScore) { bestScore = score; bestLag = lag; }
  }

  // Parabolic interpolation around the chosen lag.
  let refinedLag = bestLag;
  const y0 = corr[bestLag - 1] || 0;
  const y1 = corr[bestLag] || 0;
  const y2 = corr[bestLag + 1] || 0;
  const denom = y0 - 2 * y1 + y2;
  if (Math.abs(denom) > 1e-9) refinedLag = bestLag + (0.5 * (y0 - y2)) / denom;
  refinedLag = Math.max(lagLo, Math.min(lagHi, refinedLag));
  let bpm = (60 * fps) / refinedLag;
  while (bpm < 70) bpm *= 2;
  while (bpm > 180) bpm /= 2;

  // Find the beat phase (offset in seconds) maximizing onset energy on the grid.
  const beatFrames = (60 * fps) / bpm;
  const phases = Math.max(1, Math.round(beatFrames));
  let bestPhase = 0;
  let bestPhaseScore = -Infinity;
  for (let phase = 0; phase < phases; phase++) {
    let s = 0;
    for (let pos = phase; pos < frames; pos += beatFrames) {
      const i = Math.round(pos);
      if (i >= 0 && i < frames) s += onset[i];
    }
    if (s > bestPhaseScore) { bestPhaseScore = s; bestPhase = phase; }
  }
  let offset = bestPhase / fps;
  const beatSec = 60 / bpm;
  if (offset > beatSec * 0.5) offset -= beatSec; // center around zero; engine wraps negatives.
  if (offset < 0) offset += beatSec;

  // Confidence: peak correlation relative to mean positive correlation.
  let meanCorr = 0, count = 0;
  for (let lag = lagLo; lag <= lagHi; lag++) { meanCorr += Math.max(0, corr[lag] || 0); count++; }
  meanCorr /= Math.max(1, count);
  const confidence = Math.max(0, Math.min(1, (corr[bestLag] / (meanCorr + 1e-9) - 1) / 2.5));

  return { bpm: Math.round(bpm * 10) / 10, offset, confidence };
}

/** Given an array of tap timestamps (ms), return a robust BPM from the intervals. */
export function bpmFromTaps(tapsMs) {
  if (!tapsMs || tapsMs.length < 2) return null;
  const recent = tapsMs.slice(-9);
  const intervals = [];
  for (let i = 1; i < recent.length; i++) {
    const d = recent[i] - recent[i - 1];
    if (d > 180 && d < 1600) intervals.push(d);
  }
  if (!intervals.length) return null;
  intervals.sort((a, b) => a - b);
  const median = intervals[Math.floor(intervals.length / 2)];
  const kept = intervals.filter((d) => Math.abs(d - median) / median < 0.16);
  const avg = kept.reduce((a, b) => a + b, 0) / kept.length;
  return Math.max(50, Math.min(200, 60000 / avg));
}
