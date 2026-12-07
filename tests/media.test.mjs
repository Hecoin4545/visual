import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { Camera, MediaUplink, Voice } from "../static/media.js";

const workletSource = await readFile(new URL("../static/pcm-worklet.js", import.meta.url), "utf8");

test("two questions end on pauses with the microphone streaming throughout", () => {
  const packets = [];
  const socket = { readyState: WebSocket.OPEN, bufferedAmount: 0, send: p => packets.push(p) };
  const uplink = new MediaUplink(socket, false, () => assert.fail("Unexpected gap"));
  const pcm = new ArrayBuffer(1280); // 40 ms chunks from the worklet
  function feed(rms, chunks) {
    for (let i = 0; i < chunks; i++) uplink.sendAudio(pcm, rms);
  }
  const ends = () => packets.filter(p => typeof p === "string").map(p => JSON.parse(p).type);
  feed(0.0007, 60);
  feed(0.04, 1); // a click, not a question
  feed(0.0007, 25);
  assert.deepEqual(ends(), []);
  feed(0.035, 15);
  feed(0.0007, 10); // a 400 ms pause within the question
  feed(0.014, 12);
  feed(0.0007, 18);
  assert.deepEqual(ends(), []);
  feed(0.0007, 1);
  assert.deepEqual(ends(), ["audio_end"]);
  feed(0.0007, 80);
  feed(0.004, 8); // a soft follow-up, on the same uplink
  feed(0.0007, 25);
  assert.deepEqual(ends(), ["audio_end", "audio_end"]);
  assert.ok(packets.at(-1) instanceof Uint8Array);
});

test("a return to steady room noise ends the utterance", () => {
  const sent = [];
  const uplink = new MediaUplink({readyState: WebSocket.OPEN, bufferedAmount: 0, send: p => sent.push(p)}, false, () => {});
  const pcm = new ArrayBuffer(1280);
  for (const [rms, chunks] of [[0.012, 70], [0.08, 30], [0.012, 60]]) {
    for (let i = 0; i < chunks; i++) uplink.sendAudio(pcm, rms);
  }
  assert.equal(sent.filter(p => p === '{"type":"audio_end"}').length, 1);
});

test("a stalled upload stays bounded and recovers on the same socket", () => {
  const sent = [], gaps = [];
  const socket = { readyState: WebSocket.OPEN, bufferedAmount: 800000, send: packet => sent.push(packet) };
  const uplink = new MediaUplink(socket, true, paused => gaps.push(paused));
  const pcm = Uint8Array.of(1, 2).buffer, jpeg = Uint8Array.of(255, 216).buffer;
  for (let chunk = 0; chunk < 100; chunk++) {
    uplink.sendAudio(pcm);
    assert.equal(uplink.sendFrame(jpeg), false);
  }
  assert.deepEqual(sent, [JSON.stringify({type: "audio_end"})]);
  assert.deepEqual(gaps, [true]);
  socket.bufferedAmount = 0;
  uplink.sendAudio(pcm);
  assert.deepEqual(gaps, [true, false]);
  assert.deepEqual(sent[1], Uint8Array.of(1, 1, 2));
  assert.equal(uplink.sendFrame(jpeg), true);
  assert.equal(uplink.sendFrame(jpeg), false);
  uplink.sendAudio(pcm);
  assert.deepEqual(sent.at(-1), Uint8Array.of(1, 1, 2));
  uplink.framePending = false;
  assert.equal(uplink.sendFrame(jpeg), true);
  assert.deepEqual(sent.at(-1), Uint8Array.of(2, 255, 216));
});

test("camera yields to audio during moderate congestion and works with an older relay", () => {
  const sent = [];
  const socket = { readyState: WebSocket.OPEN, bufferedAmount: 32768, send: packet => sent.push(packet) };
  const uplink = new MediaUplink(socket, false, () => assert.fail("Unexpected audio gap"));
  assert.equal(uplink.canSendFrame(), false);
  assert.ok(uplink.compactUntil > performance.now());
  uplink.sendAudio(new ArrayBuffer(1280));
  assert.equal(sent[0].length, 1281);
  socket.bufferedAmount = 0;
  assert.equal(uplink.sendFrame(new ArrayBuffer(700000)), false);
  assert.equal(uplink.sendFrame(new ArrayBuffer(1024)), true);
  assert.equal(uplink.canSendFrame(), true);
});

test("a detailed camera image is resized to fit the upload budget", async () => {
  const sizes = [];
  const camera = {
    active: true, generation: 1, lastFrameTime: -1,
    video: {readyState: 4, currentTime: 1, videoWidth: 1280, videoHeight: 720},
    stream: {getVideoTracks: () => [{muted: false}]},
    context: {drawImage() {}},
    canvas: {
      toBlob(done) {
        sizes.push(this.width);
        done(new Blob([new Uint8Array(this.width * this.height / 2)]));
      }
    }
  };
  const image = await Camera.prototype.frame.call(camera);
  assert.equal(sizes[0], 1280);
  assert.ok(sizes.length > 1);
  assert.ok(image.size <= 128 * 1024);
  camera.video.currentTime++;
  sizes.length = 0;
  const compact = await Camera.prototype.frame.call(camera, true);
  assert.equal(sizes[0], 640);
  assert.ok(compact.size <= 64 * 1024);
});

for (const sampleRate of [16000, 44100, 48000]) {
  test(`microphone converts one second at ${sampleRate} Hz into exactly 25 PCM chunks`, () => {
    const chunks = [];
    let processor;
    runInNewContext(workletSource, {
      sampleRate,
      AudioWorkletProcessor: class { port = { postMessage: (data) => chunks.push(data) }; },
      registerProcessor: (_, Processor) => { processor = new Processor(); },
    });
    for (let consumed = 0; consumed < sampleRate; consumed += 128) {
      const block = new Float32Array(Math.min(128, sampleRate - consumed)).fill(0.1);
      assert.ok(processor.process([[block]]));
    }
    assert.equal(chunks.length, 25);
    for (const { pcm, rms, level } of chunks) {
      assert.equal(pcm.byteLength, 1280);
      assert.ok(new Int16Array(pcm).every((sample) => sample === 3277));
      assert.ok(Math.abs(level - 0.5) < 0.001);
      assert.ok(Math.abs(rms - 0.1) < 0.001);
    }
  });
}

test("stopping while the camera permission prompt is open releases a late stream", async () => {
  let grant;
  let stopped = false;
  const oldDocument = globalThis.document;
  const oldDevices = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
  globalThis.document = { createElement: () => ({ getContext: () => ({}) }) };
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: {
    getUserMedia: () => new Promise((resolve) => { grant = resolve; }),
  } });
  try {
    const video = {};
    const camera = new Camera(video);
    const opening = camera.start();
    camera.stop();
    grant({ getTracks: () => [{ stop: () => { stopped = true; } }] });
    await assert.rejects(opening, { name: "AbortError" });
    assert.ok(stopped);
    assert.equal(camera.active, false);
    assert.equal(video.srcObject, null);
  } finally {
    if (oldDocument === undefined) delete globalThis.document;
    else globalThis.document = oldDocument;
    if (oldDevices) Object.defineProperty(navigator, "mediaDevices", oldDevices);
    else delete navigator.mediaDevices;
  }
});

test("barge-in cancels scheduled audio and preserves the last completed response", async () => {
  const starts = [];
  const states = [];
  let stops = 0;
  const voice = new Voice({ onPlayback: (state) => states.push(state) });
  voice.context = {
    currentTime: 1,
    createBuffer: (_, size, rate) => ({
      getChannelData: () => new Float32Array(size), duration: size / rate,
    }),
    createBufferSource: () => ({
      connect() {}, disconnect() {}, start(t) { starts.push(t); }, stop() { stops++; },
    }),
    close() {},
  };
  voice.play(new Int16Array(2400).buffer);
  voice.play(new Int16Array(480).buffer);
  voice.finishTurn();
  voice.play(new Int16Array(240).buffer);
  voice.interrupt();
  assert.equal(stops, 3);
  assert.equal(voice.playing, false);
  assert.ok(voice.repeat());
  assert.equal(starts.length, 5);
  assert.equal(starts[0], starts[3]);
  assert.equal(starts[1], starts[4]);
  await voice.close();
  assert.equal(voice.hasResponse, false);
  assert.deepEqual(states, [true, false, true, false]);
});

test("camera switch reopens the original camera if the other device is busy", async () => {
  const previousDocument = globalThis.document;
  const previousDevices = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
  const requests = [];
  let stopped = 0;
  const video = { play: async () => {} };
  const rearStream = () => {
    const track = {
      getSettings: () => ({ deviceId: "rear", facingMode: "environment" }),
      readyState: "live",
      stop() { stopped++; this.readyState = "ended"; },
    };
    return { getTracks: () => [track], getVideoTracks: () => [track] };
  };
  globalThis.document = { createElement: () => ({ getContext: () => ({}) }) };
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: {
    async enumerateDevices() {
      return ["rear", "front"].map((deviceId) => ({ kind: "videoinput", deviceId }));
    },
    async getUserMedia(constraints) {
      requests.push(constraints.video);
      if (constraints.video.facingMode?.exact === "user") {
        throw new DOMException("Camera busy", "NotReadableError");
      }
      return rearStream();
    },
  } });
  try {
    const camera = new Camera(video);
    await camera.start();
    await assert.rejects(camera.switchCamera(), { name: "NotReadableError" });
    assert.deepEqual(requests[2].deviceId, { exact: "rear" });
    assert.ok(camera.active);
    assert.equal(camera.facing, "environment");
    assert.equal(stopped, 1);
    camera.stop();
    assert.equal(stopped, 2);
  } finally {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
    if (previousDevices) Object.defineProperty(navigator, "mediaDevices", previousDevices);
    else delete navigator.mediaDevices;
  }
});
