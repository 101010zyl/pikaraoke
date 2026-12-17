import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const { prepare, supported } = require("../../pikaraoke/static/js/phone-mic-ping.js");

let CaptureWorklet;
globalThis.sampleRate = 48000;
globalThis.currentFrame = 0;
globalThis.AudioWorkletProcessor = class {
  constructor() {
    this.port = { postMessage() {} };
  }
};
globalThis.registerProcessor = (name, Worklet) => {
  if (name === "phone-mic-capture") CaptureWorklet = Worklet;
};
require("../../pikaraoke/static/js/phone-mic-capture-worklet.js");

function setup() {
  globalThis.sampleRate = 48000;
  globalThis.currentFrame = 0;
  const packets = [];
  const listeners = new Set();
  const processor = new CaptureWorklet();
  processor.port.postMessage = (data, transfer) => {
    if (data instanceof ArrayBuffer) {
      if (transfer[0] !== data) throw new Error("Missing packet transfer");
      packets.push(data);
    }
    for (const fn of listeners) fn({ data });
  };
  const port = {
    start: vi.fn(),
    postMessage: vi.fn((data) => processor.port.onmessage({ data })),
    addEventListener: (_, fn) => listeners.add(fn),
    removeEventListener: (_, fn) => listeners.delete(fn),
  };
  const capture = { port, context: { sampleRate: 48000 } };
  function render(input) {
    const output = new Float32Array(input?.length ?? 128);
    const running = processor.process([[input]], [[output]]);
    if (output.some(Boolean)) throw new Error("Local monitoring must stay silent");
    globalThis.currentFrame += output.length;
    return running;
  }
  return { capture, listeners, packets, processor, render };
}

function samples(packet) {
  return new Int16Array(packet, 4);
}

afterEach(() => vi.useRealTimers());

describe("PCM phone microphone sender", () => {
  it("packs consecutive clipped samples into 256-frame packets across render boundaries", () => {
    const { render, packets } = setup();
    render(Float32Array.of(-2, -1, -0.5, 0, 0.5, 1, 2));
    expect(packets).toHaveLength(0);
    render(new Float32Array(505).fill(0.25));
    expect(packets.map((p) => p.byteLength)).toEqual([516, 516]);
    expect(packets.map((p) => new DataView(p).getUint32(0, true))).toEqual([0, 1]);
    expect([...samples(packets[0]).slice(0, 7)]).toEqual([
      -32768, -32768, -16384, 0, 16384, 32767, 32767,
    ]);
    expect(samples(packets[1]).every((x) => x === 8192)).toBe(true);
  });

  it("wraps the sequence and sends silence for disconnected input", () => {
    const { processor, render, packets } = setup();
    processor.sequence = 0xffffffff;
    processor.startPacket();
    for (let i = 0; i < 4; i++) render();
    expect(packets.map((p) => new DataView(p).getUint32(0, true))).toEqual([0xffffffff, 0]);
    expect(packets.every((p) => !samples(p).some(Boolean))).toBe(true);
  });

  it("silences even partially filled packets on mute, resumes and stops", () => {
    const { render, capture, packets } = setup();
    const voice = new Float32Array(128).fill(0.5);
    render(voice);
    capture.port.postMessage({ muted: true });
    render(voice);
    expect(samples(packets[0]).some(Boolean)).toBe(false);
    capture.port.postMessage({ muted: false });
    render(voice);
    render(voice);
    expect(samples(packets[1]).every((x) => x === 16384)).toBe(true);
    capture.port.postMessage({ stop: true });
    expect(render(voice)).toBe(false);
    expect(packets).toHaveLength(2);
  });

  it("measures the live PCM pipeline without replacing the sender or locally playing tones", async () => {
    const { capture, render, packets, listeners } = setup();
    expect(supported(capture)).toBe(true);
    const probe = prepare({ capture });
    expect(capture.port.postMessage).not.toHaveBeenCalled();
    const result = probe.run();
    expect(probe.run()).toBe(result);
    // Model a 12 packet (64 ms) delay from the speaker to the microphone.
    for (let i = 0; i < 500; i++) {
      const signal =
        i < 12
          ? new Float32Array(256).fill(0.25)
          : Float32Array.from(samples(packets[i - 12]), (x) => x / 32768);
      render(signal);
    }
    const { values_ms, reason } = await result;
    expect(reason).toBe("complete");
    expect(values_ms).toHaveLength(5);
    expect(values_ms.every((ms) => Math.abs(ms - 64) < 0.5)).toBe(true);
    expect(packets.slice(0, 12).every((p) => !samples(p).some(Boolean))).toBe(true);
    expect(listeners.size).toBe(0);
    probe.cancel();
    render(new Float32Array(256).fill(0.5));
    expect(samples(packets.at(-1))[0]).toBe(16384);
  });

  it("cancels before a grant, or mid-probe without leaving audio or listeners behind", async () => {
    const { capture, render, packets, listeners } = setup();
    const pending = prepare({ capture });
    pending.cancel();
    expect((await pending.run()).reason).toBe("cancelled");
    expect(capture.port.postMessage).not.toHaveBeenCalled();
    const probe = prepare({ capture });
    const result = probe.run();
    render(new Float32Array(7552));
    probe.cancel();
    probe.cancel();
    expect((await result).reason).toBe("cancelled");
    expect(listeners.size).toBe(0);
    render(new Float32Array(128).fill(0.5));
    expect(samples(packets.at(-1)).slice(0, 128).some(Boolean)).toBe(false);
    expect(samples(packets.at(-1)).at(-1)).toBe(16384);
  });

  it("stops a hung test and ignores a stale capture on the next test", async () => {
    vi.useFakeTimers();
    const { capture, processor, listeners } = setup();
    const result = prepare({ capture }).run();
    const oldId = processor.pingId;
    await vi.advanceTimersByTimeAsync(6000);
    expect((await result).reason).toBe("failed");
    expect(processor.references).toBeNull();
    expect(listeners.size).toBe(0);
    const probe = prepare({ capture });
    const retry = probe.run();
    processor.port.postMessage({ pingId: oldId, index: 4, capture: new Float32Array(22800) });
    probe.cancel();
    expect((await retry).reason).toBe("cancelled");
  });
});
