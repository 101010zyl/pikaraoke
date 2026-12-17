import { createRequire } from "node:module";
import { beforeAll, describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
let PlaybackWorklet = null;

beforeAll(() => {
  globalThis.sampleRate = 48000;
  globalThis.AudioWorkletProcessor = class {
    constructor() {
      this.port = {};
    }
  };
  globalThis.registerProcessor = (name, Worklet) => {
    if (name === "phone-mic-playback") PlaybackWorklet = Worklet;
  };
  require("../../pikaraoke/static/js/phone-mic-playback-worklet.js");
});

function playback() {
  const processor = new PlaybackWorklet();
  const send = (data) => processor.port.onmessage({ data });
  function packet(seq, amplitude = 0.5) {
    const data = new ArrayBuffer(516);
    const view = new DataView(data);
    view.setUint32(0, seq, true);
    for (let pos = 4; pos < data.byteLength; pos += 2) {
      view.setInt16(pos, amplitude * 32768, true);
    }
    send(data);
  }
  function render(quanta = 1) {
    const output = new Float32Array(128 * quanta);
    for (let i = 0; i < output.length; i += 128) {
      const running = processor.process([], [[output.subarray(i, i + 128)]]);
      if (!running) return false;
    }
    return output;
  }
  return { send, packet, render };
}

describe("bounded phone mic playback worklet", () => {
  it("validates packets, preloads, reorders across rollover, and drops duplicates", () => {
    const { packet, render, send } = playback();
    send(null);
    send(new ArrayBuffer(515));
    expect(render().every((x) => x === 0)).toBe(true);
    packet(0xffffffff, 0.25);
    packet(0xfffffffe, -1);
    packet(0xffffffff, 0.75);
    expect(render().every((x) => x === 0)).toBe(true);
    packet(1, 0.75);
    const first = render(2);
    expect(first[255]).toBe(-1);
    packet(0xfffffffe);
    packet(0, -0.5);
    const rest = render(6);
    expect([rest[0], rest[256], rest[512]]).toEqual([0.25, -0.5, 0.75]);
    expect(render().at(-1)).toBe(0);
  });

  it("fades around a missing packet while keeping later frames on time", () => {
    const { packet, render } = playback();
    for (let i = 0; i < 4; i++) if (i !== 2) packet(i);
    const audio = render(8);
    expect(audio[512]).toBeGreaterThan(0.45);
    expect(audio[560]).toBe(0);
    expect(audio[768]).toBeLessThan(0.05);
    expect(audio[816]).toBe(0.5);
  });

  it("fades into a gap when a large jump skips the currently playing packet", () => {
    const { packet, render } = playback();
    for (let i = 0; i < 3; i++) packet(i);
    expect(render().at(-1)).toBe(0.5);
    packet(100, -0.5);
    const audio = render(6);
    expect(audio[0]).toBeGreaterThan(0.45);
    expect(audio[48]).toBe(0);
    expect(audio[512]).toBeGreaterThan(-0.05);
    expect(audio.at(-1)).toBe(-0.5);
  });

  it("plays every pair one 10.67 ms batch behind the sender", () => {
    const { packet, render } = playback();
    for (let i = 0; i < 188; i += 2) {
      packet(i, (i + 1) / 256);
      packet(i + 1, (i + 2) / 256);
      const audio = render(4);
      if (i === 0) expect(audio.every((x) => x === 0)).toBe(true);
      else expect([audio[255], audio[511]]).toEqual([(i - 1) / 256, i / 256]);
    }
  });

  it("trims sustained backlog against the newest sequence even when a gap fills late", () => {
    const { packet, render } = playback();
    for (let i = 0; i < 4; i++) packet(i);
    for (let i = 4; i <= 97; i++) {
      if (i !== 94) packet(i, i / 128);
      render(2);
    }
    packet(94);
    const audio = render(6);
    expect([audio[255], audio[511], audio[767]]).toEqual([95 / 128, 96 / 128, 97 / 128]);
  });

  it("recovers from a stall and a large jump without draining backlog, then stops", () => {
    const { packet, render, send } = playback();
    for (let i = 0; i < 4; i++) packet(i);
    render(8);
    expect(render(20).at(-1)).toBe(0);
    for (let i = 100000; i < 100100; i++) packet(i, (i - 100000) / 128);
    const resumed = render(14);
    expect(resumed[127]).toBeGreaterThanOrEqual(93 / 128);
    expect(resumed).toContain(99 / 128);
    send("stop");
    packet(100100);
    expect(render()).toBe(false);
  });

  it.each([6, 8])(
    "sustains %i-packet Wi-Fi bursts for ten seconds, then returns to low latency",
    (size) => {
      const { render, packet } = playback();
      let sent = 0;
      let played;
      function sendNext() {
        packet(sent, (sent + 1) / 4096);
        sent++;
      }
      while (sent < 1875) {
        for (let i = 0; i < size; i++) sendNext();
        const audio = render(size * 2);
        if (sent < 188) continue;
        for (let i = 255; i < audio.length; i += 256) {
          const id = audio[i] * 4096;
          if (played !== undefined) expect(id).toBe(played + 1);
          played = id;
        }
        expect(sent - played).toBeLessThanOrEqual(10);
      }
      for (let i = 0; i < 400; i++) {
        sendNext();
        const id = render(2).at(-1) * 4096;
        if (i >= 375) {
          expect(id).toBe(played + 1);
          expect(sent - id).toBeLessThanOrEqual(2);
        }
        played = id;
      }
    },
  );
});
