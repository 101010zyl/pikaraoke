// Each peer uses either one PCM data channel or one Opus audio stream.
(() => {
  const SAMPLE_MS = 500;
  const BATCH_SIZE = 10;

  function milliseconds(seconds) {
    return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : null;
  }

  function delta(current, previous, field) {
    const value = current?.[field];
    const oldValue = previous?.[field];
    if (!Number.isFinite(value) || !Number.isFinite(oldValue) || value < oldValue) {
      return null;
    }
    return value - oldValue;
  }

  function perThousand(numerator, denominator) {
    return numerator !== null && denominator > 0 ? 1000 * numerator / denominator : null;
  }

  function audioReport(stats, role) {
    const type = role === "phone" ? "outbound-rtp" : "inbound-rtp";
    let audio = null;
    stats?.forEach((report) => {
      if (report.type === "data-channel" && report.label === window.PhoneMicProtocol.pcm.label) {
        audio = report;
        return;
      }
      if (report.type !== type || report.active === false) return;
      const kind = report.kind ?? report.mediaType;
      if (kind === "audio" || (!kind && stats.get(report.codecId)?.mimeType?.startsWith("audio/"))) {
        audio = report;
      }
    });
    return audio;
  }

  function measure(stats, role, audioCtx, previous) {
    const audio = audioReport(stats, role);
    const counter = audio?.type === "data-channel" ? "messages" : "packets";
    const packetCounter = counter + (role === "phone" ? "Sent" : "Received");
    const sameStream = audio && previous && audio.id === previous.id &&
      audio.ssrc === previous.ssrc && audio.timestamp > previous.timestamp;
    let baseline = sameStream ? previous : null;
    if (audio?.[packetCounter] < baseline?.[packetCounter]) baseline = null;
    const interval = delta(audio, baseline, "timestamp");
    const packets = delta(audio, baseline, packetCounter);

    if (role === "phone") {
      return {
        audio,
        metrics: {
          tx_pps: perThousand(packets, interval),
          send_queue_ms: perThousand(delta(audio, baseline, "totalPacketSendDelay"), packets),
          rtt_ms: milliseconds(window.PhoneMicProtocol.selectedRtt(stats, audio?.transportId)),
        },
      };
    }
    const emitted = delta(audio, baseline, "jitterBufferEmittedCount");
    return {
      audio,
      metrics: {
        rx_pps: perThousand(packets, interval),
        jitter_ms: milliseconds(audio?.jitter),
        lost_packets: delta(audio, baseline, "packetsLost"),
        concealed_samples: delta(audio, baseline, "concealedSamples"),
        buffer_ms: perThousand(delta(audio, baseline, "jitterBufferDelay"), emitted),
        target_buffer_ms: perThousand(delta(audio, baseline, "jitterBufferTargetDelay"), emitted),
        min_buffer_ms: perThousand(delta(audio, baseline, "jitterBufferMinimumDelay"), emitted),
        base_latency_ms: milliseconds(audioCtx?.baseLatency),
        output_latency_ms: milliseconds(audioCtx?.outputLatency),
        sample_rate_hz: Number.isFinite(audioCtx?.sampleRate) ? audioCtx.sampleRate : null,
      },
    };
  }

  function startSampler({ pc, role, audioCtx, onBatch, onRtt, readPcm }) {
    const started = performance.now();
    const pending = [];
    let running = true;
    let reading = false;
    let seq = 0;
    let previous = null;

    function flush() {
      if (pending.length) onBatch(pending.splice(0));
    }

    async function poll() {
      if (!running || reading) return;
      reading = true;
      const relativeTime = performance.now() - started;
      let stats;
      try {
        stats = await pc.getStats();
      } catch {
        // iOS and closing peers may temporarily have no stats. Keep the gap visible.
      } finally {
        reading = false;
      }
      if (!running) return;
      const { audio, metrics } = measure(stats, role, audioCtx, previous);
      if (readPcm) {
        const pcm = readPcm();
        metrics.buffer_ms = pcm?.buffer_ms ?? null;
        metrics.concealed_samples = pcm?.concealed_samples ?? null;
        metrics.dropped_packets = pcm?.dropped_packets ?? null;
      }
      previous = audio;
      pending.push({ seq: seq++, t_ms: relativeTime, ...metrics });
      if (metrics.rtt_ms != null) onRtt?.(metrics.rtt_ms / 1000);
      if (pending.length >= BATCH_SIZE) flush();
    }

    const timer = setInterval(poll, SAMPLE_MS);
    return {
      stop() {
        running = false;
        clearInterval(timer);
        flush();
      },
    };
  }

  window.PhoneMicDiag = { startSampler };
})();
