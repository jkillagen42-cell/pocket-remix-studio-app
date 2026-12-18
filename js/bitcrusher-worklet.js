/* AudioWorklet bitcrusher: bit-depth quantization + sample-rate reduction. */
class BitcrusherProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: 'bits', defaultValue: 16, minValue: 1, maxValue: 16, automationRate: 'k-rate' },
      { name: 'reduction', defaultValue: 1, minValue: 1, maxValue: 48, automationRate: 'k-rate' }
    ];
  }

  constructor() {
    super();
    this.phase = 0;
    this.holdL = 0;
    this.holdR = 0;
  }

  process(inputs, outputs, parameters) {
    const input = inputs[0];
    const output = outputs[0];
    const outCh = output.length;
    if (!input || input.length === 0) {
      for (let c = 0; c < outCh; c++) output[c].fill(0);
      return true;
    }
    const inL = input[0];
    const inR = input.length > 1 ? input[1] : input[0];
    const outL = output[0];
    const outR = outCh > 1 ? output[1] : null;
    const frames = outL.length;
    const bits = Math.max(1, Math.min(16, parameters.bits[0]));
    const steps = Math.pow(2, bits - 1);
    const reduction = Math.max(1, Math.min(48, Math.round(parameters.reduction[0])));
    let phase = this.phase;
    let holdL = this.holdL;
    let holdR = this.holdR;
    for (let i = 0; i < frames; i++) {
      if (phase <= 0) {
        phase = reduction;
        holdL = Math.round(inL[i] * steps) / steps;
        holdR = Math.round(inR[i] * steps) / steps;
      }
      phase--;
      outL[i] = holdL;
      if (outR) outR[i] = holdR;
      for (let c = 2; c < outCh; c++) output[c][i] = 0;
    }
    this.phase = phase;
    this.holdL = holdL;
    this.holdR = holdR;
    return true;
  }
}

registerProcessor('bitcrusher', BitcrusherProcessor);
