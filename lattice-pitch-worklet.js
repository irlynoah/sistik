/* Lattice Tune pitch processor
 * YIN pitch detection + pitch-synchronous overlap/add (PSOLA-style) resynthesis.
 * This keeps the short waveform/formant shape much better than a modulated delay line.
 */
class LatticePitchCorrector extends AudioWorkletProcessor {
  constructor() {
    super();
    this.settings = {
      root: 0, mode: 'Chromatic', holdMajor: false, holdMinor: false,
      customNotes: Array(12).fill(true), speed: -35, sustain: 35,
      amount: 100, stabilizer: true, lowLatency: false, bypass: false,
      referenceHz: 440, toneVolume: 1, doublerWidth: 0
    };
    this.size = 32768;
    this.inputBuffer = new Float32Array(this.size);
    this.olaBuffer = new Float32Array(this.size);
    this.weightBuffer = new Float32Array(this.size);
    this.outputBuffer = new Float32Array(this.size);
    this.frame = new Float32Array(2048);
    this.diff = new Float32Array(1024);
    this.cmnd = new Float32Array(1024);
    this.absoluteSample = 0;
    this.previousSample = 0;
    this.lastPitchMark = -1;
    this.outputPhase = 0;
    this.inputHz = 0;
    this.inputPeriod = 0;
    this.detectedMidi = null;
    this.filteredMidi = null;
    this.targetMidi = null;
    this.candidateMidi = null;
    this.candidateCount = 0;
    this.confidence = 0;
    this.ratio = 1;
    this.targetRatio = 1;
    this.messageCounter = 0;
    this.port.onmessage = (event) => {
      if (event.data && event.data.type === 'settings') {
        this.settings = { ...this.settings, ...event.data.settings };
        this.targetRatio = this.computeTargetRatio();
      }
    };
  }
  mod(value, length = this.size) {
    return ((value % length) + length) % length;
  }
  readInput(absIndex) {
    return this.inputBuffer[this.mod(absIndex)];
  }
  allowedIntervals() {
    const mode = this.settings.holdMajor ? 'Major'
      : this.settings.holdMinor ? 'Minor' : this.settings.mode;
    if (mode === 'Note') return [0];
    if (mode === 'Major') return [0, 2, 4, 5, 7, 9, 11];
    if (mode === 'Minor') return [0, 2, 3, 5, 7, 8, 10];
    if (mode === 'Custom') {
      const root = Math.max(0, Math.min(11, Number(this.settings.root) || 0));
      return (this.settings.customNotes || []).map((enabled, index) =>
        enabled ? ((index - root + 12) % 12) : -1
      ).filter(index => index >= 0);
    }
    return [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
  }
  findTarget(midi) {
    const intervals = this.allowedIntervals();
    if (!intervals.length) return Math.round(midi);
    const root = Math.max(0, Math.min(11, Number(this.settings.root) || 0));
    let nearest = Math.round(midi);
    let distance = Infinity;
    const low = Math.floor(midi) - 12;
    const high = Math.ceil(midi) + 12;
    for (let candidate = low; candidate <= high; candidate += 1) {
      const noteClass = this.mod(candidate - root, 12);
      if (!intervals.includes(noteClass)) continue;
      const delta = Math.abs(candidate - midi);
      if (delta < distance) {
        distance = delta;
        nearest = candidate;
      }
    }
    return nearest;
  }
  computeTargetRatio() {
    if (this.filteredMidi === null || this.targetMidi === null) return 1;
    const amount = Math.max(0, Math.min(100, Number(this.settings.amount) || 0)) / 100;
    return Math.pow(2, ((this.targetMidi - this.filteredMidi) * amount) / 12);
  }
  detectPitch() {
    const n = this.frame.length;
    const maxLag = Math.min(900, Math.floor(sampleRate / 60));
    const minLag = Math.max(24, Math.floor(sampleRate / 1100));
    const frameStart = this.absoluteSample - n + 1;
    let mean = 0;
    for (let i = 0; i < n; i += 1) {
      const value = this.readInput(frameStart + i);
      this.frame[i] = value;
      mean += value;
    }
    mean /= n;
    let sumSquares = 0;
    for (let i = 0; i < n; i += 1) {
      const centered = this.frame[i] - mean;
      this.frame[i] = centered;
      sumSquares += centered * centered;
    }
    const rms = Math.sqrt(sumSquares / n);
    if (rms < 0.006) {
      this.confidence = 0;
      this.detectedMidi = null;
      this.filteredMidi = null;
      this.targetMidi = null;
      this.inputHz = 0;
      this.inputPeriod = 0;
      this.targetRatio = 1;
      this.candidateMidi = null;
      this.candidateCount = 0;
      return;
    }
    const frameLength = n - maxLag;
    let cumulative = 0;
    this.cmnd.fill(1);
    for (let tau = 1; tau <= maxLag; tau += 1) {
      let difference = 0;
      for (let i = 0; i < frameLength; i += 4) {
        const delta = this.frame[i] - this.frame[i + tau];
        difference += delta * delta;
      }
      this.diff[tau] = difference;
      cumulative += difference;
      this.cmnd[tau] = cumulative > 1e-12
        ? (difference * tau) / cumulative
        : 1;
    }
    let bestTau = -1;
    const threshold = 0.16;
    for (let tau = minLag; tau < maxLag - 1; tau += 1) {
      if (this.cmnd[tau] < threshold) {
        while (tau + 1 < maxLag && this.cmnd[tau + 1] < this.cmnd[tau]) tau += 1;
        bestTau = tau;
        break;
      }
    }
    if (bestTau < 0) {
      let bestValue = 0.25;
      for (let tau = minLag; tau <= maxLag; tau += 1) {
        if (this.cmnd[tau] < bestValue) {
          bestValue = this.cmnd[tau];
          bestTau = tau;
        }
      }
    }
    if (bestTau < 0) {
      this.confidence = 0;
      this.detectedMidi = null;
      this.filteredMidi = null;
      this.targetMidi = null;
      this.inputHz = 0;
      this.inputPeriod = 0;
      this.targetRatio = 1;
      return;
    }
    const left = this.cmnd[Math.max(1, bestTau - 1)];
    const center = this.cmnd[bestTau];
    const right = this.cmnd[Math.min(maxLag, bestTau + 1)];
    const denominator = left - 2 * center + right;
    const offset = Math.abs(denominator) < 1e-9
      ? 0 : 0.5 * (left - right) / denominator;
    const period = Math.max(minLag, bestTau + Math.max(-0.5, Math.min(0.5, offset)));
    const frequency = sampleRate / period;
    const confidence = 1 - center;
    if (!Number.isFinite(frequency) || frequency < 60 || frequency > 1100 || confidence < 0.72) {
      this.confidence = confidence;
      this.detectedMidi = null;
      this.targetMidi = null;
      this.inputHz = 0;
      this.inputPeriod = 0;
      this.targetRatio = 1;
      return;
    }
    const midi = 69 + 12 * Math.log2(frequency / (Number(this.settings.referenceHz) || 440));
    this.confidence = confidence;
    this.inputHz = frequency;
    this.inputPeriod = period;
    this.detectedMidi = midi;
    this.filteredMidi = this.filteredMidi === null
      ? midi : this.filteredMidi + (midi - this.filteredMidi) * 0.45;
    const candidate = this.findTarget(this.filteredMidi);
    let accepted = this.targetMidi;
    if (accepted === null || !this.settings.stabilizer || candidate === accepted) {
      accepted = candidate;
      this.candidateMidi = null;
      this.candidateCount = 0;
    } else {
      if (this.candidateMidi !== candidate) {
        this.candidateMidi = candidate;
        this.candidateCount = 1;
      } else {
        this.candidateCount += 1;
      }
      const sustain = Math.max(0, Math.min(100, Number(this.settings.sustain) || 0));
      const required = 2 + Math.round(sustain / 40);
      if (this.candidateCount >= required) {
        accepted = candidate;
        this.candidateMidi = null;
        this.candidateCount = 0;
      }
    }
    this.targetMidi = accepted;
    this.targetRatio = this.computeTargetRatio();
  }
  scheduleGrain() {
    if (this.lastPitchMark < 0 || this.inputPeriod <= 0) return;
    const grainLength = Math.max(96, Math.min(4096, Math.round(this.inputPeriod * 2)));
    const sourceEnd = this.lastPitchMark;
    const sourceStart = sourceEnd - grainLength + 1;
    const outputStart = this.absoluteSample + 2048;
    for (let i = 0; i < grainLength; i += 1) {
      const window = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / Math.max(1, grainLength - 1));
      const source = this.readInput(sourceStart + i);
      const outputIndex = this.mod(outputStart + i);
      this.olaBuffer[outputIndex] += source * window;
      this.weightBuffer[outputIndex] += window;
    }
  }
  process(inputs, outputs) {
    const input = inputs[0];
    const output = outputs[0];
    if (!output || !output.length) return true;
    const source = input && input[0] ? input[0] : null;
    const left = output[0];
    const right = output[1] || output[0];
    if (!source) {
      left.fill(0);
      if (right !== left) right.fill(0);
      return true;
    }
    const speed = Math.max(-100, Math.min(100, Number(this.settings.speed) || 0));
    const tauMs = speed < 0
      ? 4 + ((speed + 100) / 100) * 16
      : 20 + (speed / 100) * 130;
    const smoothing = 1 - Math.exp(-1 / (sampleRate * (tauMs / 1000)));
    const width = Math.max(0, Math.min(100, Number(this.settings.doublerWidth) || 0)) / 100;
    const hop = 2048;
    for (let i = 0; i < source.length; i += 1) {
      const x = source[i] || 0;
      const absolute = this.absoluteSample;
      this.inputBuffer[this.mod(absolute)] = x;
      if (this.lastPitchMark < 0 && absolute > 2048) this.lastPitchMark = absolute;
      if (this.previousSample > 0 && x <= 0 && this.inputPeriod > 0) {
        const distance = absolute - this.lastPitchMark;
        if (distance > this.inputPeriod * 0.55 && distance < this.inputPeriod * 1.55) {
          this.lastPitchMark = absolute;
        }
      }
      this.previousSample = x;
      if ((absolute & (hop - 1)) === 0 && absolute >= this.frame.length) {
        this.detectPitch();
      }
      this.ratio += (this.targetRatio - this.ratio) * smoothing;
      if (this.inputPeriod > 0 && this.targetMidi !== null) {
        const outputPeriod = Math.max(20, this.inputPeriod / Math.max(0.5, Math.min(2, this.ratio)));
        this.outputPhase += 1 / outputPeriod;
        if (this.outputPhase >= 1) {
          this.outputPhase -= Math.floor(this.outputPhase);
          this.scheduleGrain();
        }
      }
      const ringIndex = this.mod(absolute);
      const accumulatedWeight = this.weightBuffer[ringIndex];
      const wet = accumulatedWeight > 1e-5
        ? this.olaBuffer[ringIndex] / accumulatedWeight
        : 0;
      this.olaBuffer[ringIndex] = 0;
      this.weightBuffer[ringIndex] = 0;
      const dry = absolute >= 2048 ? this.readInput(absolute - 2048) : 0;
      const correcting = this.targetMidi !== null && !this.settings.bypass
        && Math.abs(this.ratio - 1) > 0.001;
      const y = correcting ? wet : dry;
      const outputWrite = this.mod(absolute);
      this.outputBuffer[outputWrite] = y;
      const shortDelay = Math.round(sampleRate * (0.004 + width * 0.012));
      const side = this.outputBuffer[this.mod(absolute - shortDelay)];
      const stereo = y * (1 - width * 0.22) + side * width * 0.22;
      left[i] = y;
      if (right !== left) right[i] = stereo;
      this.absoluteSample += 1;
    }
    this.messageCounter += source.length;
    if (this.messageCounter >= 2048) {
      this.messageCounter = 0;
      const midi = this.detectedMidi;
      const outputMidi = midi === null ? null : midi + 12 * Math.log2(Math.max(0.0001, this.settings.bypass ? 1 : this.ratio));
      this.port.postMessage({
        type: 'telemetry', inputHz: this.inputHz,
        detectedMidi: midi, targetMidi: this.targetMidi,
        outputMidi, confidence: this.confidence
      });
    }
    return true;
  }
}
registerProcessor('lattice-pitch-corrector', LatticePitchCorrector);