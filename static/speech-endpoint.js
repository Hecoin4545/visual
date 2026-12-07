// Adaptive foreground-voice detector. Keeps background noise gated out while
// idle, opens once sustained speech-band energy rises clearly above the room
// floor, and signals end-of-stream after speech settles.
export class SpeechEndpoint {
  constructor() {
    this.levels = [];
    this.levelIndex = 0;
    this.floor = 0.001;
    this.mainLevel = 0;
    this.resetTurn();
  }

  resetTurn() {
    this.voicedMs = 0;
    this.quietMs = 0;
    this.peak = 0;
    this.active = false;
  }

  recordFloor(rms) {
    this.levels[this.levelIndex] = rms;
    this.levelIndex = (this.levelIndex + 1) % 50;
    if (this.levels.length < 2) return;
    if (this.levels.length >= 10 && this.levelIndex % 5 !== 0) return;
    const sorted = [...this.levels].sort((a, b) => a - b);
    const estimate = sorted[Math.floor(sorted.length * 0.15)];
    this.floor = this.levels.length < 10 ? Math.min(0.014, estimate) : estimate;
  }

  update(rms, sampleCount, speechBand = true) {
    const ms = sampleCount / 16; // 16 samples per millisecond at 16 kHz

    if (!this.active) {
      this.mainLevel *= Math.exp(-ms / 15000);
      this.recordFloor(rms);

      const onset = Math.max(0.0035, this.floor * 2.5, this.mainLevel * 0.10);
      if (!speechBand || rms < onset) {
        this.voicedMs = 0;
        this.peak = 0;
        return false;
      }
      this.voicedMs += ms;
      this.peak = Math.max(this.peak, rms);
      if (this.voicedMs >= 80) {
        this.active = true;
        this.quietMs = 0;
        this.mainLevel = Math.max(this.mainLevel, this.peak);
      }
      return false;
    }

    if (rms <= Math.max(this.floor * 2, this.peak * 0.45)) {
      this.recordFloor(rms);
    }

    // Hysteresis keeps softer syllables in the same turn while guaranteeing
    // steady room noise above the initial floor can still end the utterance.
    const quiet = Math.max(
      0.002,
      this.floor * 1.4,
      Math.min(this.peak * 0.65, this.peak * 0.12 + this.floor * 1.2),
    );
    if (rms > quiet && (speechBand || this.quietMs < 120)) {
      this.quietMs = 0;
      this.peak = Math.max(rms, this.peak * Math.exp(-ms / 1000));
      this.mainLevel = Math.max(this.mainLevel * 0.995, rms);
      return false;
    }
    this.quietMs += ms;
    if (this.quietMs < 760) return false;
    this.resetTurn();
    return true;
  }
}
