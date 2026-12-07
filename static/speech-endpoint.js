// Audio is always streamed to Gemini's VAD. This detector adds an explicit
// end-of-stream after speech settles, using captured audio time, not UI timers.
export class SpeechEndpoint {
  constructor() {
    this.levels = [];
    this.levelIndex = 0;
    this.floor = 0.001;
    this.resetTurn();
  }

  resetTurn() {
    this.voicedMs = 0;
    this.quietMs = 0;
    this.peak = 0;
    this.active = false;
  }

  update(rms, sampleCount) {
    const ms = sampleCount / 16; // 16 samples per millisecond at 16 kHz
    // Estimate the noise floor from the quietest portion of the last ~2 s.
    this.levels[this.levelIndex] = rms;
    this.levelIndex = (this.levelIndex + 1) % 50;
    if (this.levels.length >= 10 && this.levelIndex % 10 === 0) {
      const sorted = [...this.levels].sort((a, b) => a - b);
      this.floor = sorted[Math.floor(sorted.length * 0.15)];
    }
    if (!this.active) {
      if (rms < Math.max(0.003, this.floor * 2.1)) {
        this.resetTurn();
        return false;
      }
      this.voicedMs += ms;
      this.peak = Math.max(this.peak, rms);
      this.active = this.voicedMs >= 80;
      return false;
    }
    // Hysteresis keeps softer syllables in the same turn. Capping the quiet
    // threshold below the speech peak prevents a sustained vowel ending itself.
    const quiet = Math.min(this.peak * 0.65, Math.max(0.002, this.floor * 1.55, this.peak * 0.10));
    if (rms > quiet) {
      this.quietMs = 0;
      this.peak = Math.max(rms, this.peak * Math.exp(-ms / 1000));
      return false;
    }
    this.quietMs += ms;
    if (this.quietMs < 760) return false;
    this.resetTurn();
    return true;
  }
}
