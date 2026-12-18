/**
 * Real-time granular pitch shifter (independent of playback speed).
 * Native playbackRate controls tempo; this worklet compensates pitch by the
 * inverse tempo ratio plus the user's semitone offset. Works on a streaming
 * 46 ms ring buffer, so no full-song copies are needed.
 */
class PitchShifterProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: 'cents', defaultValue: 0, minValue: -4800, maxValue: 4800, automationRate: 'k-rate' }
    ];
  }

  constructor() {
    super();
    this.grain = 2048;      // ~46 ms at 44.1 kHz / ~43 ms at 48 kHz
    this.ringSize = 4096;
    this.ring = [new Float32Array(this.ringSize), new Float32Array(this.ringSize)];
    this.write = 0;
    this.phase = 0.5;       // second tap is offset by half a grain
    this.currentCents = 0;
    this.primed = false;
  }

  process(inputs, outputs, parameters) {
    const input = inputs[0];
    const output = outputs[0];
    const outCh = output.length;
    const inputL = input && input.length ? input[0] : null;
    const inputR = input && input.length > 1 ? input[1] : inputL;
    const outL = output[0];
    const outR = outCh > 1 ? output[1] : null;
    const frames = outL.length;
    const G = this.grain;
    const ringSize = this.ringSize;
    const ringL = this.ring[0];
    const ringR = this.ring[1];
    let w = this.write;

    if (!inputL) {
      outL.fill(0);
      if (outR) outR.fill(0);
      return true;
    }

    const targetCents = Math.max(-4800, Math.min(4800, parameters.cents[0]));
    if (!this.primed) {
      this.currentCents = targetCents;
      this.primed = true;
    } else {
      // Smooth parameter changes to avoid zipper noise.
      this.currentCents += (targetCents - this.currentCents) * 0.06;
      if (Math.abs(targetCents - this.currentCents) < 0.02) this.currentCents = targetCents;
    }
    const pitchRatio = Math.pow(2, this.currentCents / 1200);
    const phaseIncrement = (pitchRatio - 1) / G;
    let phase = this.phase;

    for (let i = 0; i < frames; i++) {
      // Write the newest input frame into the ring.
      const wi = w % ringSize;
      ringL[wi] = inputL[i] || 0;
      ringR[wi] = inputR ? (inputR[i] || 0) : (inputL[i] || 0);

      let phi0 = phase; phi0 -= Math.floor(phi0);
      let phi1 = phase + 0.5; phi1 -= Math.floor(phi1);
      const s0 = Math.sin(Math.PI * phi0);
      const s1 = Math.sin(Math.PI * phi1);
      const gain0 = s0 * s0;
      const gain1 = s1 * s1;
      const delay0 = (1 - phi0) * G + 2;
      const delay1 = (1 - phi1) * G + 2;
      const readPos0 = w - delay0;
      const readPos1 = w - delay1;
      const i0 = Math.floor(readPos0);
      const i1 = Math.floor(readPos1);
      const f0 = readPos0 - i0;
      const f1 = readPos1 - i1;

      const a0 = ((i0 % ringSize) + ringSize) % ringSize;
      const a0b = (a0 + 1) % ringSize;
      const a1 = ((i1 % ringSize) + ringSize) % ringSize;
      const a1b = (a1 + 1) % ringSize;

      const l0 = ringL[a0] + (ringL[a0b] - ringL[a0]) * f0;
      const l1 = ringL[a1] + (ringL[a1b] - ringL[a1]) * f1;
      const r0 = ringR[a0] + (ringR[a0b] - ringR[a0]) * f0;
      const r1 = ringR[a1] + (ringR[a1b] - ringR[a1]) * f1;

      outL[i] = l0 * gain0 + l1 * gain1;
      if (outR) outR[i] = r0 * gain0 + r1 * gain1;

      phase += phaseIncrement;
      w++;
    }

    // Keep the write pointer bounded to avoid precision loss on long sessions.
    if (w > ringSize * 1024) {
      const shift = w % ringSize;
      w = shift;
    }
    this.write = w;
    this.phase = phase - Math.floor(phase);
    return true;
  }
}

registerProcessor('pitch-shifter', PitchShifterProcessor);
