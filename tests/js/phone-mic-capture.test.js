import { createRequire } from "node:module";
import { beforeAll, describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
let CaptureWorklet = null;

beforeAll(() => {
  globalThis.AudioWorkletProcessor = class {
    constructor() {
      this.port = {};
    }
  };
  globalThis.registerProcessor = (name, Worklet) => {
    if (name === "phone-mic-capture") CaptureWorklet = Worklet;
  };
  require("../../pikaraoke/static/js/phone-mic-capture-worklet.js");
});

function setup() {
  const packets = [];
  const processor = new CaptureWorklet();
  processor.port.postMessage = (data, transfer) => {
    expect(transfer[0]).toBe(data);
    packets.push(data);
  };
  function render(input) {
    const output = new Float32Array(input?.length ?? 128);
    const running = processor.process([[input]], [[output]]);
    if (output.some(Boolean)) throw new Error("Local monitoring must stay silent");
    return running;
  }
  const command = (data) => processor.port.onmessage({ data });
  return { command, packets, processor, render };
}

function samples(packet) {
  return new Int16Array(packet, 4);
}

describe("PCM phone microphone sender worklet", () => {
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

  it("wraps the sequence counter and sends silence for disconnected input", () => {
    const { processor, render, packets } = setup();
    processor.sequence = 0xffffffff;
    processor.startPacket();
    for (let i = 0; i < 4; i++) render();
    expect(packets.map((p) => new DataView(p).getUint32(0, true))).toEqual([0xffffffff, 0]);
    expect(packets.every((p) => !samples(p).some(Boolean))).toBe(true);
  });

  it("silences partially filled packets on mute, resumes, and stops", () => {
    const { render, command, packets } = setup();
    const voice = new Float32Array(128).fill(0.5);
    render(voice);
    command({ muted: true });
    render(voice);
    expect(samples(packets[0]).some(Boolean)).toBe(false);
    command({ muted: false });
    render(voice);
    render(voice);
    expect(samples(packets[1]).every((x) => x === 16384)).toBe(true);
    command({ stop: true });
    expect(render(voice)).toBe(false);
    expect(packets).toHaveLength(2);
  });
});
