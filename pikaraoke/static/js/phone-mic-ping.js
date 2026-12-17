// Recordings used for acoustic matching stay on this phone.
(() => {
  const COUNT = 5;
  let nextPingId = 0;

  function chirp(rate, index) {
    const length = Math.round(rate * 0.024);
    const wave = new Float32Array(length);
    // Alternate sweep direction and bandwidth so late room echoes from the
    // preceding trial are unlikely to match the next reference.
    const low = 1200 + 90 * index;
    const high = 3300 - 50 * index;
    const start = index % 2 ? high : low;
    const end = index % 2 ? low : high;
    for (let i = 0; i < length; i++) {
      const position = i / (length - 1);
      const envelope = Math.sin(Math.PI * position) ** 2;
      const phase = 2 * Math.PI * (i / rate) * (start + (end - start) * position / 2);
      wave[i] = 0.1 * envelope * Math.sin(phase);
    }
    return wave;
  }

  function downsample(signal, stride) {
    const out = new Float32Array(Math.floor(signal.length / stride));
    for (let i = 0; i < out.length; i++) {
      let total = 0;
      for (let j = 0; j < stride; j++) total += signal[i * stride + j];
      out[i] = total / stride;
    }
    return out;
  }

  function echoDelayMs(capture, reference, rate) {
    // The reference stays below 3.3 kHz. Match at approximately 12 kHz to
    // limit computation and keep timing resolution well below a millisecond.
    const stride = Math.max(1, Math.floor(rate / 10000));
    const hz = rate / stride;
    const signal = downsample(capture, stride);
    const pattern = downsample(reference, stride);
    const length = pattern.length;
    const first = Math.ceil(hz * 0.010);
    const last = Math.min(signal.length - length, Math.floor(hz * 0.45));
    if (last < first) return null;
    const patternEnergy = pattern.reduce((sum, x) => sum + x * x, 0);
    const scores = new Float32Array(last + 1);
    const gains = new Float32Array(last + 1);
    let strongestGain = 0;
    let energy = 0;
    for (let j = 0; j < length; j++) energy += signal[first + j] ** 2;
    for (let i = first; i <= last; i++) {
      if (energy > length * 1e-8) {
        let dot = 0;
        for (let j = 0; j < length; j++) dot += signal[i + j] * pattern[j];
        scores[i] = Math.abs(dot) / Math.sqrt(energy * patternEnergy);
        if (scores[i] >= 0.45) {
          gains[i] = Math.abs(dot) / patternEnergy;
          strongestGain = Math.max(strongestGain, gains[i]);
        }
      }
      if (i < last) energy += signal[i + length] ** 2 - signal[i] ** 2;
    }

    if (strongestGain === 0) return null;
    // Use the first credible arrival, even if a later reflection is louder.
    // Correlation alone also rates a very faint copy in silence highly.
    const minimumGain = 0.2 * strongestGain;
    const lobeWidth = Math.round(hz * 0.004);
    let firstPeak = null;
    for (let onset = first; onset <= last; onset++) {
      if (gains[onset] < minimumGain) continue;
      const end = Math.min(last, onset + lobeWidth);
      let peak = onset;
      for (let i = onset + 1; i <= end; i++) {
        if (gains[i] >= minimumGain && scores[i] > scores[peak]) peak = i;
      }
      if (firstPeak === null) {
        firstPeak = peak;
      } else {
        const gainRatio = gains[peak] / gains[firstPeak];
        if (gainRatio >= 0.75 && gainRatio <= 1 / 0.75 && scores[peak] >= 0.8 * scores[firstPeak]) {
          return null;
        }
      }
      onset = end;
    }
    return firstPeak === null ? null : 1000 * firstPeak / hz;
  }

  function supported(capture) {
    if (capture) return Boolean(capture.port && capture.context);
    const Context = window.AudioContext || window.webkitAudioContext;
    return Boolean(window.isSecureContext && Context && "audioWorklet" in Context.prototype &&
      window.AudioWorkletNode && window.RTCRtpSender?.prototype?.replaceTrack);
  }

  // replaceTrack cannot be cancelled. A timeout leaves the sender's state
  // unknown, so the caller must disconnect instead of racing another swap.
  async function replaceTrackInTime(sender, track) {
    let timer;
    try {
      return await Promise.race([
        sender.replaceTrack(track).then(() => true),
        new Promise((resolve) => { timer = setTimeout(() => resolve(false), 2000); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  // A PCM sender already has a running capture graph. Keep it connected and
  // listen alongside its packet forwarder only for this test's recordings.
  function prepareCapture(capture) {
    const { port, context } = capture;
    const pingId = ++nextPingId;
    let execution;
    let finish;
    let cancelled = false;
    function execute(resolve) {
      const values = [];
      const references = Array.from({ length: COUNT }, (_, i) => chirp(context.sampleRate, i));
      const timeout = setTimeout(() => finish("failed"), 6000);
      function receive({ data }) {
        if (data?.pingId !== pingId) return;
        const ms = echoDelayMs(data.capture, references[data.index], context.sampleRate);
        if (ms !== null) values.push(ms);
        if (data.index === COUNT - 1) finish("complete");
      }
      finish = (reason) => {
        clearTimeout(timeout);
        port.removeEventListener("message", receive);
        finish = null;
        resolve({ reason, values_ms: values });
        if (reason !== "complete") port.postMessage({ cancelPing: pingId });
      };
      port.addEventListener("message", receive);
      port.start();
      port.postMessage({ references, pingId });
    }
    return {
      run: () => (execution ??= cancelled
        ? Promise.resolve({ reason: "cancelled", values_ms: [] })
        : new Promise(execute)),
      cancel() {
        cancelled = true;
        finish?.("cancelled");
      },
    };
  }

  function prepare({ pc, stream, workletUrl, onRestoreFailure, capture }) {
    if (capture) return prepareCapture(capture);
    const original = stream?.getAudioTracks()[0];
    const sender = pc?.getSenders?.().find((item) => item.track === original);
    let context;
    let ready;
    if (supported() && original && sender?.replaceTrack) {
      try {
        const Context = window.AudioContext || window.webkitAudioContext;
        context = new Context({ latencyHint: "interactive" });
        // Called synchronously inside the tap, before any Socket.IO round trip.
        ready = Promise.all([context.resume(), context.audioWorklet.addModule(workletUrl)])
          .then(() => true, () => false);
      } catch {
        ready = Promise.resolve(false);
      }
    }

    const values = [];
    let timeout;
    let execution;
    let testTrack;
    let node;
    let source;
    let destination;
    let reason;
    let closing = false;
    let settled = false;
    let interrupt;
    const interrupted = new Promise((resolve) => { interrupt = resolve; });

    function closeContext() {
      if (!context || closing || context.state === "closed") return;
      closing = true;
      context.close().catch(() => {});
    }

    function abort(why) {
      if (settled || reason) return;
      reason = why;
      if (testTrack) testTrack.enabled = false;
      interrupt(false);
      if (!execution) closeContext();
    }

    function micIsActive() {
      return original.readyState !== "ended" &&
        pc.signalingState !== "closed" && pc.connectionState !== "closed";
    }

    async function execute() {
      let result = "failed";
      let restoreFailed = false;
      timeout = setTimeout(() => abort("failed"), 6000);
      try {
        if (!ready) result = "unsupported";
        else if (await Promise.race([ready, interrupted]) && !reason && original.enabled &&
                 original.readyState !== "ended" && sender.track === original) {
          source = context.createMediaStreamSource(stream);
          destination = context.createMediaStreamDestination();
          testTrack = destination.stream.getAudioTracks()[0];
          destination.channelCount = 1;
          node = new window.AudioWorkletNode(context, "phone-mic-ping", {
            channelCount: 1, channelCountMode: "explicit", outputChannelCount: [1],
          });
          source.connect(node);
          node.connect(destination); // Only the RTP sender receives the test tones.
          const references = Array.from({ length: COUNT }, (_, i) => chirp(context.sampleRate, i));
          const done = new Promise((resolve) => {
            node.port.onmessage = ({ data }) => {
              if (reason) return;
              const ms = echoDelayMs(data.capture, references[data.index], context.sampleRate);
              if (ms !== null) values.push(ms);
              if (data.index === COUNT - 1) resolve(true);
            };
            node.onprocessorerror = () => abort("failed");
          });

          // Await even on cancellation so a pending replacement cannot overtake restoration.
          restoreFailed = !(await replaceTrackInTime(sender, testTrack));
          if (!restoreFailed && !reason) {
            node.port.postMessage({ references });
            if (await Promise.race([done, interrupted])) result = "complete";
          }
        }
      } catch {
        result = "failed";
      } finally {
        clearTimeout(timeout);
        if (testTrack) testTrack.enabled = false;
        if (node) {
          node.port.onmessage = null;
          node.port.close();
          node.disconnect();
        }
        if (source) source.disconnect();
        try {
          if (!restoreFailed && testTrack && sender.track === testTrack && micIsActive()) {
            restoreFailed = !(await replaceTrackInTime(sender, original));
          }
        } catch {
          restoreFailed = true;
        } finally {
          settled = true;
          if (testTrack) testTrack.stop();
          if (destination) destination.disconnect();
          closeContext();
        }
        if (restoreFailed && micIsActive()) {
          reason = "failed";
          onRestoreFailure?.();
        }
      }
      return { values_ms: values, reason: reason || result };
    }

    return {
      run: () => (execution ??= execute()),
      cancel: () => abort("cancelled"),
    };
  }

  window.PhoneMicPing = { supported, prepare };
  if (typeof module !== "undefined" && module.exports) {
    module.exports = { supported, prepare, chirp, echoDelayMs };
  }
})();
