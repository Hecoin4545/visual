// Average source samples over each 16 kHz output interval. The integer clock
// preserves fractional positions across render quanta, including at 44.1 kHz.
class DrishtiMicrophone extends AudioWorkletProcessor {
  constructor() {
    super();
    this.pcm = new Int16Array(640);
    this.index = 0;
    this.weight = 0;
    this.sum = 0;
    this.energy = 0;
  }

  process(inputs) {
    const channel = inputs[0]?.[0];
    if (!channel) return true;
    for (const sample of channel) {
      let remaining = 16000;
      while (remaining > 0) {
        const used = Math.min(remaining, sampleRate - this.weight);
        this.sum += sample * used;
        this.weight += used;
        remaining -= used;
        if (this.weight === sampleRate) {
          const value = Math.max(-1, Math.min(1, this.sum / sampleRate));
          this.pcm[this.index++] = Math.round(value * (value < 0 ? 32768 : 32767));
          this.energy += value * value;
          this.sum = this.weight = 0;
          if (this.index === this.pcm.length) {
            const pcm = this.pcm.buffer;
            const rms = Math.sqrt(this.energy / this.index);
            this.port.postMessage({ pcm, rms, level: Math.min(1, rms * 5) }, [pcm]);
            this.pcm = new Int16Array(640);
            this.energy = this.index = 0;
          }
        }
      }
    }
    // Unwritten output channels remain silent. Connect to the audio graph
    // so browsers keep pulling microphone input without playing it locally.
    return true;
  }
}

registerProcessor("drishti-microphone", DrishtiMicrophone);
