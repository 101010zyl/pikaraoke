// The controller lives for one connected phone mic. The base layout survives SPA navigation.
window.PhoneMicDiagnosticsUI = {
  connect({ pc, stream, socket, onRtt, onRestoreFailure, capture }) {
    const t = window.translations;
    const $button = $("#phone-mic-ping");
    const $result = $("#phone-mic-ping-result");
    const supported = window.PhoneMicPing.supported(capture);
    let sessionId = null;
    let sampler = null;
    let activePing = null;
    let muted = false;
    let closed = false;

    function send(action, data = {}) {
      if (socket.connected && sessionId) {
        socket.emit("phone_mic_diag", { action, session_id: sessionId, ...data });
      }
    }

    function renderButton() {
      $button.prop("disabled", !sessionId || !supported || muted);
      $button.text(activePing ? t.phoneMicCancelPing : t.phoneMicAcousticPing);
    }

    function receive(message) {
      if (closed || !message || !message.session_id) return;
      if (message.action === "started" && !sessionId) {
        sessionId = message.session_id;
        sampler = window.PhoneMicDiag.startSampler({
          pc, role: "phone", onRtt,
          onBatch: (samples) => send("samples", { samples }),
        });
        renderButton();
      }
      if (message.session_id !== sessionId) return;
      if (message.action === "buffer") {
        const ms = message.buffer_ms;
        $("#phone-mic-buffer").text(Number.isFinite(ms) ? Math.round(ms) + " ms" : "—");
      } else if (message.action === "log_error") {
        $("#phone-mic-diag-log-error").text(t.phoneMicLogError);
      }
    }

    function cancelPing() {
      if (!activePing || activePing.cancelled) return;
      activePing.cancelled = true;
      activePing.controller.cancel();
      send("ping_end", { result: { reason: "cancelled", values_ms: [] } });
      $result.text(t.phoneMicPingCancelled);
    }

    function showResult(result) {
      if (result.reason === "unsupported") return $result.text(t.phoneMicPingUnavailable);
      if (result.reason !== "complete") return $result.text(t.phoneMicPingFailed);
      const values = [...result.values_ms].sort((a, b) => a - b);
      const hits = String(values.length);
      if (values.length < 3) return $result.text(t.phoneMicPingRetry.replace("{hits}", hits));
      const middle = (values.length - 1) / 2;
      const median = Math.round((values[Math.floor(middle)] + values[Math.ceil(middle)]) / 2);
      $result.text(t.phoneMicPingResult.replace("{ms}", String(median)).replace("{hits}", hits));
    }

    async function ping() {
      if (activePing) return cancelPing();
      if (closed || muted || !sessionId || !supported || !socket.connected) return;
      let operation;
      try {
        // iOS requires resume() inside this click, before the asynchronous lock request.
        const controller = window.PhoneMicPing.prepare({
          pc, stream, workletUrl: window.pikaraokeConfig.captureWorkletUrl, onRestoreFailure, capture,
        });
        operation = { controller, cancelled: false };
        activePing = operation;
        renderButton();
        $result.text(t.phoneMicPingMeasuring);
        const reply = await socket.timeout(3000).emitWithAck("phone_mic_diag", {
          action: "ping_start", session_id: sessionId,
        });
        if (closed || operation.cancelled) return;
        if (!reply?.ok) {
          $result.text(reply?.reason === "busy" ? t.phoneMicPingBusy : t.phoneMicPingFailed);
          return;
        }
        const result = await controller.run();
        if (closed || operation.cancelled) return;
        send("ping_end", { result });
        showResult(result);
      } catch {
        if (!closed && !operation?.cancelled) {
          send("ping_end", { result: { reason: "failed", values_ms: [] } });
          $result.text(t.phoneMicPingFailed);
        }
      } finally {
        if (operation) operation.controller.cancel();
        if (activePing === operation) activePing = null;
        if (!closed) renderButton();
      }
    }

    $("#phone-mic-diag-controls").removeClass("is-hidden");
    $("#phone-mic-buffer").text("—");
    $("#phone-mic-diag-log-error").text("");
    $result.text(supported ? "" : t.phoneMicPingUnavailable);
    renderButton();
    $button.on("click.phonemicdiag", ping);
    socket.on("phone_mic_diag", receive);
    socket.emit("phone_mic_diag", { action: "start" });

    return {
      setMuted(value) {
        muted = value;
        if (muted) cancelPing();
        renderButton();
      },
      cancelPing,
      stop() {
        closed = true;
        cancelPing();
        if (sampler) sampler.stop();
        socket.off("phone_mic_diag", receive);
        $button.off("click.phonemicdiag");
        $("#phone-mic-diag-controls").addClass("is-hidden");
      },
    };
  },
};
