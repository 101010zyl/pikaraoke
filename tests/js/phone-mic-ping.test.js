import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const implementation = "../../pikaraoke/static/js/";
const { chirp, echoDelayMs, prepare, supported } = require(implementation + "phone-mic-ping.js");
const processorCode = readFileSync(require.resolve(implementation + "phone-mic-capture-worklet.js"), "utf8");

function noise(length) {
  let seed = 42;
  return Float32Array.from({ length }, () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed / 2 ** 32 - 0.5) * 0.008;
  });
}

function addEcho(capture, wave, offset, gain = 0.4) {
  wave.forEach((x, i) => { capture[offset + i] += x * gain; });
}

describe("sample-frame acoustic detection", () => {
  it.each([44100, 48000])("finds each worklet emission through a noisy %i Hz loop", (rate) => {
    const delay = Math.round(rate * 0.1234);
    const references = Array.from({ length: 5 }, (_, i) => chirp(rate, i));
    const captures = [];
    let processor;
    const scope = {
      sampleRate: rate, currentFrame: 0, Float32Array,
      AudioWorkletProcessor: class {
        constructor() {
          this.port = { postMessage: (message) => captures.push(message) };
        }
      },
      registerProcessor: (name, Worklet) => {
        if (name === "phone-mic-ping") processor = new Worklet();
      },
    };
    runInNewContext(processorCode, scope);
    processor.port.onmessage({ data: { references } });

    const frames = 3 * rate;
    const mic = noise(frames + 256);
    const playback = new Float32Array(frames + delay + 256);
    for (let start = 0; start < frames; start += 128) {
      scope.currentFrame = start;
      const output = new Float32Array(128);
      processor.process([[mic.subarray(start, start + 128)]], [[output]]);
      playback.set(output, start);
      for (let j = 0; j < 128 && start + j + delay < frames; j++) {
        mic[start + j + delay] += output[j] * 0.45;
      }
    }

    expect(captures).toHaveLength(5);
    const chirpStart = Math.round(rate * 0.15);
    for (const { index, capture } of captures) {
      const offset = chirpStart + index * Math.round(rate * 0.5);
      expect(playback.subarray(offset, offset + references[index].length)).toEqual(references[index]);
      expect(playback[offset + references[index].length + 10]).toBe(0);
      expect(Math.abs(echoDelayMs(capture, references[index], rate) - 123.4)).toBeLessThan(0.5);
    }
  });

  it.each([[0.2, 0.65], [-0.6, 0.14]])(
    "selects the first credible arrival with direct gain %f and reflected gain %f",
    (direct, reflected) => {
      const rate = 44100;
      const capture = noise(Math.round(rate * 0.475));
      const ref = chirp(rate, 1);
      addEcho(capture, ref, Math.round(rate * 0.120), direct);
      addEcho(capture, ref, Math.round(rate * 0.144), reflected);
      expect(Math.abs(echoDelayMs(capture, ref, rate) - 120)).toBeLessThan(0.5);
    },
  );

  it("rejects noise, silence and ambiguous reflections", () => {
    const rate = 48000;
    const signal = noise(rate / 2);
    const ref = chirp(rate, 0);
    expect(echoDelayMs(signal, ref, rate)).toBeNull();
    expect(echoDelayMs(new Float32Array(rate / 2), ref, rate)).toBeNull();
    addEcho(signal, ref, rate * 0.10);
    addEcho(signal, ref, rate * 0.15);
    expect(echoDelayMs(signal, ref, rate)).toBeNull();
  });
});

function setup() {
  const synthetic = { enabled: true, stop: vi.fn() };
  const original = { enabled: true, readyState: "live" };
  const stream = { getAudioTracks: () => [original] };
  const sender = { track: original };
  sender.replaceTrack = vi.fn(async (track) => { sender.track = track; });
  const pc = { getSenders: () => [sender], signalingState: "stable" };
  const graph = () => ({ connect: vi.fn(), disconnect: vi.fn() });
  const source = graph();
  const destination = Object.assign(graph(), { stream: { getAudioTracks: () => [synthetic] } });
  const state = { synthetic, original, source, destination, sender, pc };
  class FakeContext {
    constructor() { state.context = this; }
    get audioWorklet() { return { addModule: async () => {} }; }
    resume = vi.fn(async () => {});
    close = vi.fn(async () => { this.state = "closed"; });
    sampleRate = 48000;
    createMediaStreamSource = () => source;
    createMediaStreamDestination = () => destination;
  }
  class FakeNode {
    constructor() { state.node = this; }
    connect = vi.fn();
    disconnect = vi.fn();
    port = { postMessage: vi.fn(), close: vi.fn() };
  }
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("AudioContext", FakeContext);
  vi.stubGlobal("AudioWorkletNode", FakeNode);
  vi.stubGlobal("RTCRtpSender", class { replaceTrack() {} });

  state.onRestoreFailure = vi.fn();
  state.start = () => prepare({ pc, stream, workletUrl: "/worklet.js", onRestoreFailure: state.onRestoreFailure });
  state.complete = async () => {
    await vi.waitFor(() => expect(state.node?.port.postMessage).toHaveBeenCalled());
    const [{ references }] = state.node.port.postMessage.mock.calls[0];
    for (const [index, ref] of references.entries()) {
      const capture = new Float32Array(48000 * 0.475);
      addEcho(capture, ref, 4800);
      state.node.port.onmessage({ data: { index, capture } });
    }
  };
  return state;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("acoustic test on the live RTP sender", () => {
  it("unlocks audio on the tap and switches the track only after run", async () => {
    const env = setup();
    const probe = env.start();
    expect(env.context.resume).toHaveBeenCalledOnce();
    expect(env.sender.replaceTrack).not.toHaveBeenCalled();
    const measuring = probe.run();
    await env.complete();
    const result = await measuring;
    expect(result.reason).toBe("complete");
    expect(result.values_ms).toHaveLength(5);
    expect(result.values_ms.every((ms) => Math.abs(ms - 100) < 0.5)).toBe(true);
    expect(env.source.connect).toHaveBeenCalledWith(env.node);
    expect(env.node.connect).toHaveBeenCalledExactlyOnceWith(env.destination);
    expect(env.destination.channelCount).toBe(1);
    probe.cancel();
    probe.cancel();
    expect(env.sender.replaceTrack.mock.calls).toEqual([[env.synthetic], [env.original]]);
    expect(env.synthetic.stop).toHaveBeenCalledOnce();
    expect(env.context.close).toHaveBeenCalledOnce();
  });

  it("cancels before the server grant without touching the sender", async () => {
    const env = setup();
    const probe = env.start();
    probe.cancel();
    probe.cancel();
    expect(env.context.close).toHaveBeenCalledOnce();
    expect((await probe.run()).reason).toBe("cancelled");
    expect(env.context.close).toHaveBeenCalledOnce();
    expect(env.sender.replaceTrack).not.toHaveBeenCalled();
  });

  it("cancels when muted and restores that same muted track", async () => {
    const env = setup();
    const probe = env.start();
    const measuring = probe.run();
    await vi.waitFor(() => expect(env.sender.track).toBe(env.synthetic));
    env.original.enabled = false;
    probe.cancel();
    expect(env.synthetic.enabled).toBe(false);
    expect((await measuring).reason).toBe("cancelled");
    expect(env.sender.track).toBe(env.original);
    expect(env.sender.track.enabled).toBe(false);
  });

  it("waits for a pending track replacement on cancellation", async () => {
    const env = setup();
    let installed;
    env.sender.replaceTrack.mockImplementationOnce((track) =>
      new Promise((resolve) => { installed = () => { env.sender.track = track; resolve(); }; }));
    const probe = env.start();
    const measuring = probe.run();
    await vi.waitFor(() => expect(installed).toBeTypeOf("function"));
    probe.cancel();
    installed();
    expect((await measuring).reason).toBe("cancelled");
    expect(env.sender.track).toBe(env.original);
    expect(env.node.port.postMessage).not.toHaveBeenCalled();
  });

  it.each(["install", "restore"])("disconnects if the %s swap never settles", async (step) => {
    vi.useFakeTimers();
    const env = setup();
    const pending = () => new Promise(() => {});
    if (step === "install") env.sender.replaceTrack.mockImplementationOnce(pending);
    const probe = env.start();
    const measuring = probe.run();
    await vi.advanceTimersByTimeAsync(0);
    if (step === "restore") {
      env.sender.replaceTrack.mockImplementationOnce(pending);
      probe.cancel();
    }
    await vi.advanceTimersByTimeAsync(1999);
    expect(env.onRestoreFailure).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect((await measuring).reason).toBe("failed");
    expect(env.sender.replaceTrack).toHaveBeenCalledTimes(step === "install" ? 1 : 2);
    expect(env.onRestoreFailure).toHaveBeenCalledOnce();
    expect(env.synthetic.stop).toHaveBeenCalledOnce();
    expect(env.context.close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("leaves the mic active if temporary replacement fails", async () => {
    const env = setup();
    env.sender.replaceTrack.mockRejectedValueOnce(new Error("renegotiation required"));
    expect((await env.start().run()).reason).toBe("failed");
    expect(env.sender.track).toBe(env.original);
    expect(env.onRestoreFailure).not.toHaveBeenCalled();
    expect(env.synthetic.stop).toHaveBeenCalledOnce();
  });

  it("alerts the caller if restoring the microphone fails", async () => {
    const env = setup();
    const probe = env.start();
    const measuring = probe.run();
    await vi.waitFor(() => expect(env.sender.track).toBe(env.synthetic));
    env.sender.replaceTrack.mockRejectedValueOnce(new Error("restore refused"));
    probe.cancel();
    expect((await measuring).reason).toBe("failed");
    expect(env.onRestoreFailure).toHaveBeenCalledOnce();
    expect(env.context.close).toHaveBeenCalledOnce();
  });

  it("does not restore tracks into a closed connection", async () => {
    const env = setup();
    const probe = env.start();
    const measuring = probe.run();
    await vi.waitFor(() => expect(env.sender.track).toBe(env.synthetic));
    env.pc.signalingState = "closed";
    env.original.readyState = "ended";
    probe.cancel();
    expect((await measuring).reason).toBe("cancelled");
    expect(env.sender.replaceTrack).toHaveBeenCalledTimes(1);
  });

  it("reports unsupported without switching the sender", async () => {
    const env = setup();
    vi.stubGlobal("AudioWorkletNode", undefined);
    expect(supported()).toBe(false);
    expect(await env.start().run()).toEqual({ values_ms: [], reason: "unsupported" });
    expect(env.sender.replaceTrack).not.toHaveBeenCalled();
  });
});
