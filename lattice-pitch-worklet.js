class LatticePitchCorrector extends AudioWorkletProcessor {
  constructor() {
    super();
    this.settings = { root: 0, mode: 'Chromatic', holdMajor: false, holdMinor: false, customNotes: Array(12).fill(true), speed: -35, sustain: 35, amount: 100, stabilizer: true, lowLatency: false, bypass: false, referenceHz: 440, toneVolume: 1, doublerWidth: 0 };
    this.buffer = new Float32Array(32768);
    this.outputBuffer = new Float32Array(32768);
    this.writeIndex = 0;
    this.outputIndex = 0;
    this.detectCounter = 0;
    this.messageCounter = 0;
    this.phase = 0;
    this.ratio = 1;
    this.targetRatio = 1;
    this.detectedMidi = null;
    this.targetMidi = null;
    this.candidateMidi = null;
    this.candidateCount = 0;
    this.confidence = 0;
    this.inputHz = 0;
    this.correlations = new Float32Array(1024);
    this.port.onmessage = (event) => {
      if (event.data && event.data.type === 'settings') this.settings = { ...this.settings, ...event.data.settings };
    };
  }
  wrap(value) { return ((value % 1) + 1) % 1; }
  readDelay(delaySamples) {
    const size = this.buffer.length;
    let position = this.writeIndex - delaySamples;
    while (position < 0) position += size;
    position %= size;
    const i0 = Math.floor(position);
    const i1 = (i0 + 1) % size;
    const frac = position - i0;
    return this.buffer[i0] * (1 - frac) + this.buffer[i1] * frac;
  }
  readOutputDelay(delaySamples) {
    const size = this.outputBuffer.length;
    let position = this.outputIndex - delaySamples;
    while (position < 0) position += size;
    position %= size;
    const i0 = Math.floor(position);
    const i1 = (i0 + 1) % size;
    const frac = position - i0;
    return this.outputBuffer[i0] * (1 - frac) + this.outputBuffer[i1] * frac;
  }
  allowedIntervals() {
    const mode = this.settings.holdMajor ? 'Major' : this.settings.holdMinor ? 'Minor' : this.settings.mode;
    if (mode === 'Note') return [0];
    if (mode === 'Major') return [0, 2, 4, 5, 7, 9, 11];
    if (mode === 'Minor') return [0, 2, 3, 5, 7, 8, 10];
    if (mode === 'Custom') {
      const root = Math.max(0, Math.min(11, Number(this.settings.root) || 0));
      return (this.settings.customNotes || []).map((enabled, index) => enabled ? ((index - root + 12) % 12) : -1).filter(index => index >= 0);
    }
    return [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
  }
  findTarget(midi) {
    const intervals = this.allowedIntervals();
    if (!intervals.length) return Math.round(midi);
    const root = Math.max(0, Math.min(11, Number(this.settings.root) || 0));
    let nearest = Math.round(midi);
    let distance = Infinity;
    for (let candidate = Math.floor(midi) - 12; candidate <= Math.ceil(midi) + 12; candidate++) {
      const noteClass = ((candidate - root) % 12 + 12) % 12;
      if (!intervals.includes(noteClass)) continue;
      const d = Math.abs(candidate - midi);
      if (d < distance) { distance = d; nearest = candidate; }
    }
    return nearest;
  }
  detectPitch() {
    const n = 2048;
    let sumSquares = 0;
    const start = (this.writeIndex - n + this.buffer.length) % this.buffer.length;
    for (let i = 0; i < n; i += 1) {
      const sample = this.buffer[(start + i) % this.buffer.length];
      sumSquares += sample * sample;
    }
    const rms = Math.sqrt(sumSquares / n);
    if (rms < 0.008) { this.confidence = 0; this.detectedMidi = null; this.targetMidi = null; this.targetRatio = 1; return; }
    const minLag = Math.max(24, Math.floor(sampleRate / 1000));
    const maxLag = Math.min(850, Math.floor(sampleRate / 60));
    const frameLength = n - maxLag;
    let globalLag = -1;
    let globalCorrelation = 0;
    for (let lag = minLag; lag <= maxLag; lag++) {
      let dot = 0, energyA = 0, energyB = 0;
      for (let i = 0; i < frameLength; i += 2) {
        const a = this.buffer[(start + i) % this.buffer.length];
        const b = this.buffer[(start + i + lag) % this.buffer.length];
        dot += a * b;
        energyA += a * a;
        energyB += b * b;
      }
      const correlation = dot / (Math.sqrt(energyA * energyB) + 1e-12);
      this.correlations[lag] = correlation;
      if (correlation > globalCorrelation) { globalCorrelation = correlation; globalLag = lag; }
    }
    const correlations = this.correlations;
    // Choose the first strong local maximum: a later multiple of the period
    // can correlate more strongly and otherwise be mistaken for a subharmonic.
    let bestLag = -1;
    let bestCorrelation = 0;
    for (let lag = minLag + 1; lag < maxLag; lag++) {
      const correlation = correlations[lag];
      if (correlation >= correlations[lag - 1] && correlation > correlations[lag + 1] && correlation > 0.62) {
        bestLag = lag;
        bestCorrelation = correlation;
        break;
      }
    }
    if (bestLag < 0) {
      bestLag = globalLag;
      bestCorrelation = globalCorrelation;
    }
    this.confidence = bestCorrelation;
    if (bestLag < 0 || bestCorrelation < 0.62) { this.detectedMidi = null; this.targetMidi = null; this.targetRatio = 1; return; }
    // Parabolic interpolation around the selected autocorrelation peak.
    const previousCorrelation = correlations[Math.max(minLag, bestLag - 1)];
    const nextCorrelation = correlations[Math.min(maxLag, bestLag + 1)];
    const denominator = previousCorrelation - 2 * bestCorrelation + nextCorrelation;
    const offset = Math.abs(denominator) < 1e-9 ? 0 : 0.5 * (previousCorrelation - nextCorrelation) / denominator;
    const period = Math.max(minLag, bestLag + Math.max(-0.5, Math.min(0.5, offset)));
    const frequency = sampleRate / period;
    if (!Number.isFinite(frequency) || frequency < 60 || frequency > 1100) { this.detectedMidi = null; this.targetMidi = null; this.targetRatio = 1; return; }
    const midi = 69 + 12 * Math.log2(frequency / (Number(this.settings.referenceHz) || 440));
    const target = this.findTarget(midi);
    this.inputHz = frequency;
    this.detectedMidi = midi;
    let acceptedTarget = target;
    if (this.settings.stabilizer) {
      const currentTarget = this.targetMidi;
      if (currentTarget !== null && target !== currentTarget && this.candidateMidi !== target) {
        this.candidateMidi = target;
        this.candidateCount = 1;
        acceptedTarget = currentTarget;
      } else if (currentTarget !== null && target !== currentTarget && this.candidateMidi === target) {
        this.candidateCount += 1;
        const required = 2 + Math.round((Number(this.settings.sustain) || 0) / 35);
        if (this.candidateCount < required) acceptedTarget = currentTarget;
        else { acceptedTarget = target; this.candidateCount = 0; this.candidateMidi = null; }
      } else {
        this.candidateCount = 0;
        this.candidateMidi = null;
      }
    }
    this.targetMidi = acceptedTarget;
    const amount = Math.max(0, Math.min(100, Number(this.settings.amount) || 0)) / 100;
    this.targetRatio = Math.pow(2, ((acceptedTarget - midi) * amount) / 12);
  }
  process(inputs, outputs) {
    const input = inputs[0];
    const output = outputs[0];
    if (!output || !output.length) return true;
    const source = input && input[0] ? input[0] : null;
    const left = output[0];
    const right = output[1] || output[0];
    if (!source) { left.fill(0); if (right !== left) right.fill(0); return true; }
    const normalBase = Math.round(sampleRate * 0.012);
    const normalRange = Math.round(sampleRate * 0.060);
    const lowBase = Math.round(sampleRate * 0.006);
    const lowRange = Math.round(sampleRate * 0.024);
    const baseDelay = this.settings.lowLatency ? lowBase : normalBase;
    const delayRange = this.settings.lowLatency ? lowRange : normalRange;
    const width = Math.max(0, Math.min(100, Number(this.settings.doublerWidth) || 0)) / 100;
    const speed = Math.max(-100, Math.min(100, Number(this.settings.speed) || 0));
    const tauMs = speed < 0 ? 3 + ((speed + 100) / 100) * 37 : 40 + (speed / 100) * 140;
    const smoothing = 1 - Math.exp(-1 / (sampleRate * (tauMs / 1000)));
    for (let i = 0; i < source.length; i++) {
      const x = source[i] || 0;
      this.buffer[this.writeIndex] = x;
      this.writeIndex = (this.writeIndex + 1) % this.buffer.length;
      this.outputBuffer[this.outputIndex] = 0;
      this.outputIndex = (this.outputIndex + 1) % this.outputBuffer.length;
      this.detectCounter += 1;
      if (this.detectCounter >= 1024) { this.detectCounter = 0; this.detectPitch(); }
      this.ratio += (this.targetRatio - this.ratio) * smoothing;
      const phaseStep = (1 - this.ratio) / Math.max(1, delayRange);
      this.phase = this.wrap(this.phase + phaseStep);
      const phaseB = this.wrap(this.phase + 0.5);
      const delayA = baseDelay + this.phase * delayRange;
      const delayB = baseDelay + phaseB * delayRange;
      const weightA = 0.5 - 0.5 * Math.cos(2 * Math.PI * this.phase);
      const weightB = 1 - weightA;
      const shifted = this.settings.bypass ? x : this.readDelay(delayA) * weightA + this.readDelay(delayB) * weightB;
      const y = shifted;
      const shortDelay = Math.round(sampleRate * (0.004 + width * 0.012));
      const widthSample = this.readOutputDelay(shortDelay);
      const stereo = y * (1 - width * 0.22) + widthSample * width * 0.22;
      this.outputBuffer[(this.outputIndex - 1 + this.outputBuffer.length) % this.outputBuffer.length] = y;
      left[i] = y;
      if (right !== left) right[i] = stereo;
    }
    this.messageCounter += source.length;
    if (this.messageCounter >= 2048) {
      this.messageCounter = 0;
      const midi = this.detectedMidi;
      const outputMidi = midi === null ? null : midi + 12 * Math.log2(Math.max(0.0001, this.settings.bypass ? 1 : this.ratio));
      this.port.postMessage({ type: 'telemetry', inputHz: this.inputHz, detectedMidi: midi, targetMidi: this.targetMidi, outputMidi, confidence: this.confidence });
    }
    return true;
  }
}
registerProcessor('lattice-pitch-corrector', LatticePitchCorrector);
