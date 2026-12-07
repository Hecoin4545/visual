import { NoiseSuppressor } from "./noise-suppressor.js";
import { SpeechEndpoint } from "./speech-endpoint.js";

const WORKLET = new URL("./pcm-worklet.js", import.meta.url);
const stopTracks = (stream) => stream?.getTracks().forEach((track) => track.stop());
const cancelled = () => new DOMException("Device request cancelled.", "AbortError");

// Leave room for PCM and controls even when sending a detailed camera image.
const MAX_FRAME_BYTES = 128 * 1024;
const VIDEO_QUEUE_LIMIT = 16 * 1024;
const AUDIO_QUEUE_LIMIT = 192 * 1024;
const PRE_ROLL_CHUNKS = 6;

export class MediaUplink {
  constructor(socket, frameAck, onAudioGap) {
    this.socket = socket;
    this.frameAck = frameAck;
    this.onAudioGap = onAudioGap;
    this.framePending = false;
    this.compactUntil = 0;
    this.audioGap = false;
    this.endpoint = new SpeechEndpoint();
    this.preRoll = [];
  }

  canSendFrame() {
    if (this.socket.readyState !== WebSocket.OPEN) return false;
    if (this.framePending || this.socket.bufferedAmount > VIDEO_QUEUE_LIMIT) {
      this.compactUntil = performance.now() + 5000;
      return false;
    }
    this.resumeAfterGap();
    return true;
  }

  resumeAfterGap() {
    if (this.audioGap) {
      this.audioGap = false;
      this.onAudioGap(false);
    }
  }

  sendPacket(kind, bytes) {
    const packet = new Uint8Array(1 + bytes.byteLength);
    packet[0] = kind;
    packet.set(new Uint8Array(bytes), 1);
    this.socket.send(packet);
  }

  sendFrame(bytes) {
    if (!this.canSendFrame() || bytes.byteLength > MAX_FRAME_BYTES) return false;
    this.sendPacket(2, bytes);
    this.framePending = this.frameAck;
    return true;
  }

  endAudio() {
    this.preRoll.length = 0;
    this.endpoint.resetTurn();
    if (this.socket.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify({type: 'audio_end'}));
    }
  }

  sendAudio(bytes, rms, speechBand = true) {
    if (this.socket.readyState !== WebSocket.OPEN) return;
    const queued = this.socket.bufferedAmount;
    if (queued + bytes.byteLength + 1 > AUDIO_QUEUE_LIMIT) {
      if (!this.audioGap) {
        this.audioGap = true;
        this.endAudio();
        this.onAudioGap(true);
      }
      return;
    }
    if (this.audioGap) {
      if (queued > VIDEO_QUEUE_LIMIT) return;
      this.resumeAfterGap();
    }
    if (!Number.isFinite(rms)) {
      this.sendPacket(1, bytes);
      return;
    }
    const wasActive = this.endpoint.active;
    if (this.endpoint.update(rms, bytes.byteLength / 2, speechBand)) {
      this.endAudio();
      return;
    }
    if (!this.endpoint.active) {
      this.preRoll.push(bytes);
      if (this.preRoll.length > PRE_ROLL_CHUNKS) this.preRoll.shift();
      return;
    }
    if (!wasActive) {
      for (const chunk of this.preRoll) this.sendPacket(1, chunk);
      this.preRoll.length = 0;
    }
    this.sendPacket(1, bytes);
  }
}

function devices() {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error("Camera and microphone access requires HTTPS or localhost and a supported browser.");
  }
  return navigator.mediaDevices;
}

function lens(track) {
  const reported = track.getSettings().facingMode;
  if (reported) return reported;
  if (/front|face.?time|user/i.test(track.label)) return "user";
  if (/back|rear|environment/i.test(track.label)) return "environment";
  return "unknown";
}

export class Camera {
  constructor(video, { onEnded = () => {} } = {}) {
    this.video = video;
    this.onEnded = onEnded;
    this.canvas = document.createElement("canvas");
    this.context = this.canvas.getContext("2d", { alpha: false });
    this.generation = 0;
    this.stream = null;
    this.facing = "unknown";
    this.requestedFacing = "environment";
    this.lastFrameTime = -1;
    video.playsInline = true;
    video.muted = true;
  }

  get active() {
    return this.stream?.getVideoTracks()[0]?.readyState === "live";
  }

  get size() {
    return this.active && this.video.videoWidth
      ? `${this.video.videoWidth} × ${this.video.videoHeight}`
      : "";
  }

  stop() {
    this.generation++;
    stopTracks(this.stream);
    this.stream = null;
    this.video.srcObject = null;
    this.facing = "unknown";
    this.lastFrameTime = -1;
    this.canvas.width = this.canvas.height = 0;
  }

  async attach(selection, generation, requestedFacing) {
    const stream = await devices().getUserMedia({
      video: { width: { ideal: 1280 }, height: { ideal: 720 }, ...selection },
      audio: false,
    });
    if (generation !== this.generation) {
      stopTracks(stream);
      throw cancelled();
    }
    const track = stream.getVideoTracks()[0];
    this.stream = stream;
    this.facing = lens(track);
    this.requestedFacing = requestedFacing;
    track.onended = () => {
      if (stream !== this.stream) return;
      this.stop();
      this.onEnded();
    };
    this.video.srcObject = stream;
    try {
      await this.video.play();
    } catch (error) {
      if (generation !== this.generation) throw cancelled();
      stopTracks(stream);
      this.stream = this.video.srcObject = null;
      this.facing = "unknown";
      throw error;
    }
    if (generation !== this.generation) throw cancelled();
  }

  async start(facing = "environment") {
    this.stop();
    await this.attach({ facingMode: { ideal: facing } }, this.generation, facing);
  }

  async switchCamera() {
    if (!this.active) return this.start();
    const oldTrack = this.stream.getVideoTracks()[0];
    const oldId = oldTrack.getSettings().deviceId;
    const oldFacing = this.facing === "unknown" ? this.requestedFacing : this.facing;
    const nextFacing = oldFacing === "environment" ? "user" : "environment";
    const before = this.generation;
    const cameras = (await devices().enumerateDevices()).filter((d) => d.kind === "videoinput");
    if (before !== this.generation) throw cancelled();
    if (cameras.length === 1 && cameras[0].deviceId === oldId) {
      throw new Error("Only one camera is available on this device.");
    }
    // Mobile browsers can require releasing the current lens before opening another.
    this.stop();
    const generation = this.generation;
    try {
      const next = cameras.find((device) => device.deviceId && device.deviceId !== oldId);
      try {
        await this.attach({ facingMode: { exact: nextFacing } }, generation, nextFacing);
      } catch (error) {
        if (generation !== this.generation || !["OverconstrainedError", "NotFoundError"].includes(error.name)) throw error;
        if (!next) throw error;
        await this.attach({ deviceId: { exact: next.deviceId } }, generation, nextFacing);
      }
      if (oldId && this.stream.getVideoTracks()[0].getSettings().deviceId === oldId) {
        // Some external webcams ignore facingMode even when it is exact.
        if (!next) throw new Error("A second camera is unavailable.");
        stopTracks(this.stream);
        this.stream = this.video.srcObject = null;
        await this.attach({ deviceId: { exact: next.deviceId } }, generation, nextFacing);
      }
    } catch (error) {
      if (generation !== this.generation) throw cancelled();
      if (!this.active) {
        const original = oldId ? { deviceId: { exact: oldId } } : { facingMode: { ideal: oldFacing } };
        await this.attach(original, generation, oldFacing);
      }
      throw error;
    }
  }

  async frame(compact = false) {
    const video = this.video;
    const generation = this.generation;
    if (!this.active || this.stream.getVideoTracks()[0].muted ||
        video.readyState < 2 || !video.videoWidth || video.currentTime === this.lastFrameTime) return null;
    let scale = Math.min(1, (compact ? 640 : 1280) / Math.max(video.videoWidth, video.videoHeight));
    const budget = compact ? MAX_FRAME_BYTES / 2 : MAX_FRAME_BYTES;
    while (generation === this.generation && this.active && video.readyState >= 2) {
      const width = Math.max(1, Math.round(video.videoWidth * scale));
      const height = Math.max(1, Math.round(video.videoHeight * scale));
      if (this.canvas.width !== width || this.canvas.height !== height) {
        this.canvas.width = width;
        this.canvas.height = height;
      }
      this.context.drawImage(video, 0, 0, width, height);
      this.lastFrameTime = video.currentTime;
      const blob = await new Promise(resolve => this.canvas.toBlob(resolve, "image/jpeg", compact ? 0.7 : 0.83));
      if (!blob || generation !== this.generation) return null;
      if (blob.size <= budget) return blob;
      if (Math.max(width, height) <= 160) return null;
      scale *= Math.min(0.75, Math.sqrt(budget / blob.size));
    }
    return null;
  }
}

export class Voice {
  constructor({ onAudio, onLevel, onEnded, onPlayback } = {}) {
    this.onAudio = onAudio;
    this.onLevel = onLevel;
    this.onEnded = onEnded;
    this.onPlayback = onPlayback;
    this.context = null;
    this.workletReady = null;
    this.micGeneration = 0;
    this.sources = new Set();
    this.nextStart = 0;
    this.current = [];
    this.currentLength = 0;
    this.lastResponse = [];
  }

  get playing() { return this.sources.size > 0; }
  get hasResponse() { return this.lastResponse.length > 0; }

  async unlock() {
    if (!this.context) {
      const Context = window.AudioContext || window.webkitAudioContext;
      if (!Context) throw new Error("This browser does not support Web Audio.");
      this.context = new Context({ latencyHint: "interactive" });
    }
    const context = this.context;
    if (context.state !== "running") await context.resume();
    if (this.context !== context) throw cancelled();
  }

  async startMic() {
    this.stopMic();
    const generation = this.micGeneration;
    await this.unlock();
    const context = this.context;
    if (!context?.audioWorklet) throw new Error("Microphone streaming requires a browser with AudioWorklet on HTTPS or localhost.");
    if (!this.workletReady) this.workletReady = context.audioWorklet.addModule(WORKLET);
    try {
      await this.workletReady;
    } catch (error) {
      if (this.context === context) this.workletReady = null;
      throw error;
    }
    if (generation !== this.micGeneration) throw cancelled();
    const stream = await devices().getUserMedia({ audio: {
      channelCount: { ideal: 1 }, echoCancellation: true, noiseSuppression: true, autoGainControl: false,
    }, video: false });
    if (generation !== this.micGeneration) {
      stopTracks(stream);
      throw cancelled();
    }
    this.micStream = stream;
    try {
      const capture = new AudioWorkletNode(context, "drishti-microphone", {
        channelCount: 1, channelCountMode: "explicit", outputChannelCount: [1],
      });
      this.capture = capture;
      this.suppressor = new NoiseSuppressor();
      this.input = context.createMediaStreamSource(stream);
      capture.port.onmessage = ({ data }) => {
        if (generation !== this.micGeneration) return;
        const clean = this.suppressor.process(data.pcm);
        this.onAudio?.(clean.pcm, clean.rms, clean.speechBand);
        this.onLevel?.(clean.level);
      };
      const lost = () => {
        if (generation !== this.micGeneration) return;
        this.stopMic();
        this.onEnded?.();
      };
      stream.getAudioTracks()[0].onended = lost;
      capture.onprocessorerror = lost;
      if (typeof context.createBiquadFilter === "function") {
        this.highpass = context.createBiquadFilter();
        this.highpass.type = "highpass";
        this.highpass.frequency.value = 110;
        this.highpass.Q.value = 0.707;
        this.lowpass = context.createBiquadFilter();
        this.lowpass.type = "lowpass";
        this.lowpass.frequency.value = 7200;
        this.lowpass.Q.value = 0.707;
        this.input.connect(this.highpass);
        this.highpass.connect(this.lowpass);
        this.lowpass.connect(capture);
      } else {
        this.input.connect(capture);
      }
      capture.connect(context.destination);
    } catch (error) {
      this.stopMic();
      throw error;
    }
  }

  stopMic() {
    this.micGeneration++;
    stopTracks(this.micStream);
    this.micStream = null;
    this.input?.disconnect();
    this.input = null;
    this.highpass?.disconnect();
    this.highpass = null;
    this.lowpass?.disconnect();
    this.lowpass = null;
    this.suppressor = null;
    if (this.capture) {
      this.capture.disconnect();
      this.capture.port.onmessage = null;
      this.capture.port.close();
      this.capture = null;
    }
    this.onLevel?.(0);
  }

  schedule(pcm) {
    const context = this.context;
    if (!context || !pcm.length) return;
    const buffer = context.createBuffer(1, pcm.length, 24000);
    const output = buffer.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) output[i] = pcm[i] / 32768;
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    const wasPlaying = this.playing;
    this.sources.add(source);
    source.onended = () => {
      source.disconnect();
      if (this.sources.delete(source) && !this.playing) this.onPlayback?.(false);
    };
    const start = Math.max(context.currentTime + 0.012, this.nextStart);
    source.start(start);
    this.nextStart = start + buffer.duration;
    if (!wasPlaying) this.onPlayback?.(true);
  }

  play(bytes) {
    if (!this.context || !bytes.byteLength || bytes.byteLength % 2 !== 0) return;
    const pcm = bytes instanceof ArrayBuffer ? new Int16Array(bytes) :
      new Int16Array(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength).slice().buffer);
    this.schedule(pcm);
    this.currentLength += pcm.length;
    // Bound the in-memory replay cache to two minutes per response.
    if (this.currentLength <= 24000 * 120) this.current.push(pcm);
    else this.current.length = 0;
  }

  finishTurn() {
    if (this.currentLength) this.lastResponse = this.current;
    this.current = [];
    this.currentLength = 0;
  }

  interrupt() {
    const wasPlaying = this.playing;
    for (const source of this.sources) {
      source.onended = null;
      source.stop();
      source.disconnect();
    }
    this.sources.clear();
    this.nextStart = 0;
    this.current = [];
    this.currentLength = 0;
    if (wasPlaying) this.onPlayback?.(false);
  }

  repeat() {
    if (!this.hasResponse || !this.context) return false;
    this.interrupt();
    for (const pcm of this.lastResponse) this.schedule(pcm);
    return true;
  }

  close() {
    this.stopMic();
    this.interrupt();
    this.lastResponse = [];
    const context = this.context;
    this.context = null;
    this.workletReady = null;
    if (context && context.state !== "closed") return context.close();
    return Promise.resolve();
  }
}
