// Real-time 16 kHz spectral noise suppressor and speech-band analyzer.
// Uses a 512-point STFT (75% overlap Hann window, exact COLA = 1.5) with
// minimum-statistics noise tracking and Wiener spectral gain smoothing.

const FFT_SIZE = 512;
const HALF = FFT_SIZE >> 1;
const HOP = 128; // 8 ms at 16 kHz; divides 640-sample (40 ms) worklet chunks evenly.
const INV_COLA = 1 / 1.5;

// Frequency bin boundaries at 16 kHz (31.25 Hz / bin):
//   < 94 Hz  (bins 0..2):   sub-vocal rumble, AC/fan hum, wind, desk thumps
//   188..3500 Hz (6..112):  core human speech energy for main-voice detection
//   > 7000 Hz (225..256):   broadband hiss and clatter
const VOICE_LOW_BIN = 3;
const VOICE_HIGH_BIN = 224;
const SPEECH_BAND_LOW = 6;
const SPEECH_BAND_HIGH = 112;

const INITIAL_NOISE_PSD = 1e-6;
const OVERSUBTRACT = 1.65;
const GAIN_FLOOR = 0.04;
const MIN_WINDOW_HOPS = 300; // ~2.4 s sliding minimum-statistics window

const HANN = new Float64Array(FFT_SIZE);
for (let i = 0; i < FFT_SIZE; i++) {
  HANN[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / FFT_SIZE));
}

const BIT_REV = new Uint16Array(FFT_SIZE);
for (let i = 0, bits = 9; i < FFT_SIZE; i++) {
  let rev = 0;
  for (let b = 0; b < bits; b++) {
    if ((i >> b) & 1) rev |= 1 << (bits - 1 - b);
  }
  BIT_REV[i] = rev;
}

const COS_TAB = new Float64Array(HALF);
const SIN_TAB = new Float64Array(HALF);
for (let i = 0; i < HALF; i++) {
  const angle = (-2 * Math.PI * i) / FFT_SIZE;
  COS_TAB[i] = Math.cos(angle);
  SIN_TAB[i] = Math.sin(angle);
}

function fft(re, im, inverse = false) {
  for (let i = 0; i < FFT_SIZE; i++) {
    const j = BIT_REV[i];
    if (i < j) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }
  const sign = inverse ? -1 : 1;
  for (let size = 2; size <= FFT_SIZE; size <<= 1) {
    const half = size >> 1;
    const step = FFT_SIZE / size;
    for (let start = 0; start < FFT_SIZE; start += size) {
      for (let k = 0; k < half; k++) {
        const tw = k * step;
        const wr = COS_TAB[tw];
        const wi = sign * SIN_TAB[tw];
        const even = start + k;
        const odd = even + half;
        const tr = wr * re[odd] - wi * im[odd];
        const ti = wr * im[odd] + wi * re[odd];
        re[odd] = re[even] - tr;
        im[odd] = im[even] - ti;
        re[even] += tr;
        im[even] += ti;
      }
    }
  }
  if (inverse) {
    for (let i = 0; i < FFT_SIZE; i++) {
      re[i] /= FFT_SIZE;
      im[i] /= FFT_SIZE;
    }
  }
}

export class NoiseSuppressor {
  constructor() {
    this.inputRing = new Float64Array(FFT_SIZE);
    this.outputOverlap = new Float64Array(FFT_SIZE);
    this.pending = [];
    this.re = new Float64Array(FFT_SIZE);
    this.im = new Float64Array(FFT_SIZE);
    this.power = new Float64Array(HALF + 1);
    this.noisePsd = new Float64Array(HALF + 1).fill(INITIAL_NOISE_PSD);
    this.gain = new Float64Array(HALF + 1).fill(1);
    this.targetGain = new Float64Array(HALF + 1).fill(1);
    this.minHistory = new Float64Array(MIN_WINDOW_HOPS).fill(Infinity);
    this.minIndex = 0;
    this.minCount = 0;
    this.hops = 0;
  }

  processHop(hopSamples, out, outOffset) {
    this.hops++;
    this.inputRing.copyWithin(0, HOP);
    this.inputRing.set(hopSamples, FFT_SIZE - HOP);

    const { re, im, power, noisePsd, gain, targetGain } = this;
    for (let i = 0; i < FFT_SIZE; i++) {
      re[i] = this.inputRing[i] * HANN[i];
      im[i] = 0;
    }
    fft(re, im, false);

    let speechPower = 0;
    let maxSpeechBin = 0;
    let noiseSpeechRef = 0;
    for (let k = 0; k <= HALF; k++) {
      const p = (re[k] * re[k] + im[k] * im[k]) / FFT_SIZE;
      power[k] = p;
      if (k >= SPEECH_BAND_LOW && k <= SPEECH_BAND_HIGH) {
        speechPower += p;
        if (p > maxSpeechBin) maxSpeechBin = p;
        noiseSpeechRef += noisePsd[k];
      }
    }

    const speechBins = SPEECH_BAND_HIGH - SPEECH_BAND_LOW + 1;
    const meanSpeechBin = speechPower / speechBins;
    const crestFactor = meanSpeechBin > 1e-12 ? maxSpeechBin / meanSpeechBin : 0;

    this.minHistory[this.minIndex] = speechPower;
    this.minIndex = (this.minIndex + 1) % MIN_WINDOW_HOPS;
    if (this.minCount < MIN_WINDOW_HOPS) this.minCount++;
    let minRecentSpeech = Infinity;
    for (let i = 0; i < this.minCount; i++) {
      if (this.minHistory[i] < minRecentSpeech) minRecentSpeech = this.minHistory[i];
    }

    // Adapt fast during the initial ~200 ms if the signal is flat/stationary noise,
    // and slowly over 2.4 s if the ambient floor rises persistently.
    const startupNoise = this.hops >= 4 && this.hops <= 30 && crestFactor < 10;
    const noiseElevated = this.minCount >= MIN_WINDOW_HOPS && minRecentSpeech > noiseSpeechRef * 1.8;
    const isNoiseFrame = speechPower <= noiseSpeechRef * 2.2;

    for (let k = 0; k <= HALF; k++) {
      const p = power[k];
      if (p < noisePsd[k]) {
        noisePsd[k] = 0.82 * noisePsd[k] + 0.18 * p;
      } else if (startupNoise) {
        noisePsd[k] = 0.85 * noisePsd[k] + 0.15 * p;
      } else if (isNoiseFrame) {
        noisePsd[k] = 0.92 * noisePsd[k] + 0.08 * p;
      } else if (noiseElevated && crestFactor < 10) {
        noisePsd[k] = 0.97 * noisePsd[k] + 0.03 * p;
      }
    }

    for (let k = 0; k <= HALF; k++) {
      if (k < VOICE_LOW_BIN) {
        targetGain[k] = 0.02;
      } else {
        const snr = power[k] / (noisePsd[k] + 1e-12);
        const wiener = Math.max(GAIN_FLOOR, (snr - OVERSUBTRACT) / Math.max(snr, 1e-12));
        targetGain[k] = k > VOICE_HIGH_BIN ? Math.min(wiener, 0.15) : wiener;
      }
    }

    let cleanSpeechEnergy = 0;
    let cleanTotalEnergy = 0;
    for (let k = 0; k <= HALF; k++) {
      let smoothed = targetGain[k];
      if (k > VOICE_LOW_BIN && k < HALF) {
        smoothed = 0.2 * targetGain[k - 1] + 0.6 * targetGain[k] + 0.2 * targetGain[k + 1];
      }
      const g = 0.55 * gain[k] + 0.45 * smoothed;
      gain[k] = g;
      re[k] *= g;
      im[k] *= g;
      if (k > 0 && k < HALF) {
        re[FFT_SIZE - k] = re[k];
        im[FFT_SIZE - k] = -im[k];
      }
      const cleanBinEnergy = power[k] * g * g;
      cleanTotalEnergy += cleanBinEnergy;
      if (k >= SPEECH_BAND_LOW && k <= SPEECH_BAND_HIGH) {
        cleanSpeechEnergy += cleanBinEnergy;
      }
    }

    fft(re, im, true);
    for (let i = 0; i < FFT_SIZE; i++) {
      this.outputOverlap[i] += re[i] * HANN[i] * INV_COLA;
    }
    for (let i = 0; i < HOP; i++) {
      out[outOffset + i] = this.outputOverlap[i];
    }
    this.outputOverlap.copyWithin(0, HOP);
    this.outputOverlap.fill(0, FFT_SIZE - HOP);

    return { cleanSpeechEnergy, cleanTotalEnergy };
  }

  process(pcmBuffer) {
    const input = new Int16Array(pcmBuffer);
    for (let i = 0; i < input.length; i++) {
      this.pending.push(input[i] / 32768);
    }

    const hops = Math.floor(this.pending.length / HOP);
    const outCount = hops * HOP;
    const floatOut = new Float64Array(outCount);
    let speechEnergy = 0;
    let totalEnergy = 0;

    for (let h = 0; h < hops; h++) {
      const start = h * HOP;
      const hopSlice = this.pending.slice(start, start + HOP);
      const stats = this.processHop(hopSlice, floatOut, start);
      speechEnergy += stats.cleanSpeechEnergy;
      totalEnergy += stats.cleanTotalEnergy;
    }
    if (outCount > 0) {
      this.pending.splice(0, outCount);
    }

    const pcmOut = new Int16Array(outCount);
    let sumSq = 0;
    for (let i = 0; i < outCount; i++) {
      const clamped = Math.max(-1, Math.min(1, floatOut[i]));
      pcmOut[i] = Math.round(clamped * (clamped < 0 ? 32768 : 32767));
      sumSq += clamped * clamped;
    }

    const rms = outCount > 0 ? Math.sqrt(sumSq / outCount) : 0;
    const speechRatio = totalEnergy > 1e-12 ? speechEnergy / totalEnergy : 0;
    const speechBand = rms >= 0.002 && speechRatio >= 0.35;
    const level = speechBand ? Math.min(1, rms * 5) : 0;
    return { pcm: pcmOut.buffer, rms, level, speechBand };
  }
}
