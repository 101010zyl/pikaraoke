import "../../pikaraoke/static/js/phone-mic-protocol.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../../pikaraoke/static/js/phone-mic-diag.js";

const inAudio = { id: "in", type: "inbound-rtp", kind: "audio", ssrc: 123 };
const outAudio = { id: "out", type: "outbound-rtp", kind: "audio", ssrc: 123 };

function report(...entries) {
  return new Map(entries.map((entry) => [entry.id, entry]));
}

function collect(updates, options = {}) {
  const pc = { getStats: vi.fn() };
  for (const update of updates) pc.getStats.mockResolvedValueOnce(update);
  const onBatch = vi.fn();
  const onRtt = vi.fn();
  const sampler = window.PhoneMicDiag.startSampler({ pc, role: "splash", onBatch, onRtt, ...options });
  return { pc, onBatch, onRtt, sampler };
}

describe("phone mic diagnostic sampling", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("batches ten samples and computes receiver rates from the report timestamps", async () => {
    const updates = Array.from({ length: 10 }, (_, i) => report({
      ...inAudio, timestamp: i * 625, packetsReceived: i * 50,
      jitter: 0.004, packetsLost: i, concealedSamples: i * 480,
      jitterBufferDelay: i * 300, jitterBufferMinimumDelay: i * 120,
      jitterBufferTargetDelay: i * 360, jitterBufferEmittedCount: i * 2400,
    }));
    const { sampler, onBatch } = collect(updates, {
      audioCtx: { baseLatency: 0.012, outputLatency: 0, sampleRate: 48000 },
    });
    await vi.advanceTimersByTimeAsync(4999);
    expect(onBatch).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    const [batch] = onBatch.mock.calls[0];
    expect(batch).toHaveLength(10);
    expect(batch[0]).toMatchObject({ seq: 0, t_ms: 500, buffer_ms: null, rx_pps: null });
    expect(batch[9]).toEqual({
      seq: 9, t_ms: 5000, rx_pps: 80, jitter_ms: 4, lost_packets: 1,
      concealed_samples: 480, buffer_ms: 125, min_buffer_ms: 50, target_buffer_ms: 150,
      base_latency_ms: 12, output_latency_ms: 0, sample_rate_hz: 48000,
    });
    sampler.stop();
    expect(onBatch).toHaveBeenCalledTimes(1);
  });

  it("uses the audio transport's selected ICE pair and sends a partial batch only once", async () => {
    const transport = { type: "transport", id: "t", selectedCandidatePairId: "picked" };
    const pair = { type: "candidate-pair", id: "picked", currentRoundTripTime: 0.01 };
    const other = { type: "candidate-pair", id: "unused", state: "succeeded", currentRoundTripTime: 1 };
    const first = { ...outAudio, transportId: "t", timestamp: 1000, packetsSent: 50, totalPacketSendDelay: 2 };
    const next = { ...first, timestamp: 1500, packetsSent: 75, totalPacketSendDelay: 2.125 };
    const { sampler, onBatch, onRtt } = collect(
      [report(first, transport, pair, other), report(next, transport, pair, other)], { role: "phone" },
    );
    await vi.advanceTimersByTimeAsync(1000);
    sampler.stop();
    sampler.stop();
    expect(onBatch).toHaveBeenCalledTimes(1);
    const [batch] = onBatch.mock.calls[0];
    expect(batch[1]).toMatchObject({ tx_pps: 50, send_queue_ms: 5, rtt_ms: 10 });
    expect(onRtt).toHaveBeenCalledTimes(2);
    expect(onRtt).toHaveBeenCalledWith(0.01);
  });

  it("counts PCM messages and reports the worklet queue without inventing RTP stats", async () => {
    const channel = { id: "pcm", type: "data-channel", label: "pcm-48k-v1" };
    const readPcm = vi.fn().mockReturnValueOnce({
      buffer_ms: 14.8, concealed_samples: 128, dropped_packets: 3,
    });
    const { sampler, onBatch } = collect([
      report({ ...channel, timestamp: 1000, messagesReceived: 90 }),
      report({ ...channel, timestamp: 1500, messagesReceived: 184 }),
    ], { readPcm });
    await vi.advanceTimersByTimeAsync(1000);
    sampler.stop();
    const [first, second] = onBatch.mock.calls[0][0];
    expect(first).toMatchObject({
      buffer_ms: 14.8, concealed_samples: 128, dropped_packets: 3, lost_packets: null,
    });
    expect(second).toMatchObject({
      buffer_ms: null, concealed_samples: null, rx_pps: 188, target_buffer_ms: null,
    });
  });

  it("leaves missing iOS fields, unchanged denominators and stream counter resets unavailable", async () => {
    const first = { ...inAudio, timestamp: 1000, packetsReceived: 50, jitterBufferEmittedCount: 900, jitterBufferDelay: 18 };
    const { sampler, onBatch } = collect([
      report(first),
      report({ ...first, timestamp: 1500, packetsReceived: 60 }),
      report({ ...first, timestamp: 2000, ssrc: 456 }),
      report({ ...first, timestamp: 2500, ssrc: 456, packetsReceived: 0 }),
      report({ ...first, timestamp: 2500, ssrc: 456, packetsReceived: 0 }),
    ]);
    await vi.advanceTimersByTimeAsync(2500);
    sampler.stop();
    const [batch] = onBatch.mock.calls[0];
    expect(batch[1]).toMatchObject({ rx_pps: 20, buffer_ms: null, jitter_ms: null, target_buffer_ms: null, sample_rate_hz: null });
    for (const sample of batch.slice(2)) {
      expect(sample.rx_pps).toBeNull();
      expect(sample.buffer_ms).toBeNull();
    }
  });

  it("rejects ambiguous ICE fallback; one nominated succeeded pair is usable", async () => {
    const nominated = { id: "a", type: "candidate-pair", state: "succeeded", nominated: true, currentRoundTripTime: 0 };
    const { sampler, onBatch } = collect([
      report(nominated), report(nominated, { ...nominated, id: "b" }),
    ], { role: "phone" });
    await vi.advanceTimersByTimeAsync(1000);
    sampler.stop();
    expect(onBatch.mock.calls[0][0].map((sample) => sample.rtt_ms)).toEqual([0, null]);
  });

  it("skips overlapping reads, drops late results after stop, and records read failures as gaps", async () => {
    let resolvePending;
    const { pc, sampler, onBatch } = collect([]);
    pc.getStats.mockRejectedValueOnce(new Error("unavailable")).mockImplementationOnce(
      () => new Promise((resolve) => { resolvePending = resolve; }),
    );
    await vi.advanceTimersByTimeAsync(2500);
    expect(pc.getStats).toHaveBeenCalledTimes(2);
    sampler.stop();
    resolvePending(report(inAudio));
    await vi.advanceTimersByTimeAsync(1000);
    expect(onBatch).toHaveBeenCalledTimes(1);
    expect(onBatch.mock.calls[0][0]).toHaveLength(1);
    expect(onBatch.mock.calls[0][0][0].rx_pps).toBeNull();
  });
});
