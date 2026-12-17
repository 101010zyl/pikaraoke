/**
 * Persistent WebRTC phone microphone sender.
 *
 * Mounted once at the base.html layout level (outside .box) so SPA page
 * transitions never interrupt an active vocal stream.
 */

const CONNECT_TIMEOUT_MS = 10000;
const STATS_POLL_MS = 1500;
const OPUS_SAMPLE_RATE = 48000;

let pc = null;
let mediaStream = null;
let micRequest = 0;
let pendingCandidates = [];
let isConnecting = false;
let isLive = false;
let isMuted = false;
let connectTimer = null;
let statsTimer = null;
let wakeLock = null;
let socketBound = false;

function isPhoneMicSupported(win = window) {
  const cfg = win && win.pikaraokeConfig;
  if (!cfg || cfg.phoneMicEnabled !== true) return false;
  if (!win.isSecureContext) return false;
  if (
    !win.navigator ||
    !win.navigator.mediaDevices ||
    typeof win.navigator.mediaDevices.getUserMedia !== "function"
  ) {
    return false;
  }
  return typeof win.RTCPeerConnection === "function";
}

function getTranslations() {
  return window.translations || {};
}

function notify(message, category) {
  if (message && typeof window.showNotification === "function") {
    window.showNotification(message, category);
  }
}

async function acquireWakeLock() {
  if (!navigator.wakeLock || typeof navigator.wakeLock.request !== "function") {
    return;
  }
  try {
    const activePc = pc;
    const lock = await navigator.wakeLock.request("screen");
    if (activePc !== pc || !isLive) {
      await lock.release();
      return;
    }
    wakeLock = lock;
    lock.addEventListener("release", () => {
      if (wakeLock === lock) wakeLock = null;
    });
  } catch {
    // Battery saver or backgrounded tabs may refuse a screen wake lock.
  }
}

function releaseWakeLock() {
  if (wakeLock) {
    wakeLock.release().catch(() => {});
    wakeLock = null;
  }
}

function renderPhoneMicUi() {
  const $bar = $("#phone-mic-bar");
  if (!$bar.length) return;
  const t = getTranslations();

  const $iconWrap = $("#phone-mic-icon");
  const $icon = $iconWrap.find("i");
  const $status = $("#phone-mic-status");
  const $rtt = $("#phone-mic-rtt");
  const $liveControls = $("#phone-mic-live-controls");
  const $muteBtn = $("#phone-mic-mute");
  const $muteIcon = $muteBtn.find("i");
  const $muteLabel = $("#phone-mic-mute-label");
  const $toggleBtn = $("#phone-mic-toggle");
  const $toggleIcon = $toggleBtn.find("i");
  const $toggleLabel = $("#phone-mic-toggle-label");

  $status.removeClass("is-dark is-info is-success is-warning");
  $iconWrap.removeClass("has-text-grey-light has-text-info has-text-success has-text-warning");
  $toggleBtn.removeClass("is-primary is-danger");
  $muteBtn.removeClass("is-warning");

  if (isConnecting || isLive) {
    $toggleBtn.addClass("is-danger");
    $toggleIcon.attr("class", "ph ph-stop");
    $toggleLabel.text(t.phoneMicStop || "Stop");
  }
  if (isConnecting) {
    $status.addClass("is-info").text(t.phoneMicStatusConnecting || "Connecting");
    $iconWrap.addClass("has-text-info");
    $icon.attr("class", "ph ph-microphone");
    $liveControls.addClass("is-hidden");
    $rtt.addClass("is-hidden").text("");
  } else if (isLive) {
    if (isMuted) {
      $status.addClass("is-warning").text(t.phoneMicStatusMuted || "Muted");
      $iconWrap.addClass("has-text-warning");
      $icon.attr("class", "ph ph-microphone-slash");
      $muteBtn.addClass("is-warning");
      $muteIcon.attr("class", "ph ph-microphone-slash");
      $muteLabel.text(t.phoneMicUnmute || "Unmute");
    } else {
      $status.addClass("is-success").text(t.phoneMicStatusLive || "Live");
      $iconWrap.addClass("has-text-success");
      $icon.attr("class", "ph ph-microphone");
      $muteIcon.attr("class", "ph ph-microphone");
      $muteLabel.text(t.phoneMicMute || "Mute");
    }
    $liveControls.removeClass("is-hidden");
  } else {
    $status.addClass("is-dark").text(t.phoneMicStatusOff || "Off");
    $iconWrap.addClass("has-text-grey-light");
    $icon.attr("class", "ph ph-microphone-slash");
    $liveControls.addClass("is-hidden");
    $rtt.addClass("is-hidden").text("");
    $toggleBtn.addClass("is-primary");
    $toggleIcon.attr("class", "ph ph-microphone");
    $toggleLabel.text(t.phoneMicStart || "Start Mic");
  }
}

function clearTimers() {
  if (connectTimer) {
    clearTimeout(connectTimer);
    connectTimer = null;
  }
  if (statsTimer) {
    clearInterval(statsTimer);
    statsTimer = null;
  }
}

function updateRttDisplay(rttSeconds) {
  const $rtt = $("#phone-mic-rtt");
  if (!$rtt.length) return;
  if (typeof rttSeconds !== "number" || !isFinite(rttSeconds) || rttSeconds < 0) {
    return;
  }
  const ms = Math.max(1, Math.round(rttSeconds * 1000));
  const template = getTranslations().phoneMicRtt || "RTT {ms} ms";
  $rtt.text(template.replace("{ms}", String(ms))).removeClass("is-hidden");
}

function startStatsPolling() {
  if (statsTimer) clearInterval(statsTimer);
  const poll = async () => {
    if (!pc || !isLive || typeof pc.getStats !== "function") return;
    try {
      const peer = pc;
      const stats = await peer.getStats();
      if (peer === pc && isLive) updateRttDisplay(window.PhoneMicProtocol.selectedRtt(stats));
    } catch {
      // Ignore transient stats failures while tearing down.
    }
  };
  poll();
  statsTimer = setInterval(poll, STATS_POLL_MS);
}

function emitGain(gainValue) {
  if (!window.socket || (!isLive && !isConnecting)) return;
  const parsed = parseFloat(gainValue);
  if (!Number.isFinite(parsed)) return;
  const clamped = window.PhoneMicProtocol.clampGain(parsed);
  $("#phone-mic-gain-value").text(clamped + "×");
  window.socket.emit("phone_mic_gain", { gain: clamped });
}

function stopMic(notifyServer = true) {
  micRequest++;
  const wasActive = isLive || isConnecting || pc !== null || mediaStream !== null;
  clearTimers();
  releaseWakeLock();

  if (mediaStream) {
    mediaStream.getTracks().forEach((track) => {
      track.onended = null;
      track.stop();
    });
    mediaStream = null;
  }

  if (pc) {
    pc.onicecandidate = null;
    pc.onconnectionstatechange = null;
    pc.close();
    pc = null;
  }

  pendingCandidates = [];
  isConnecting = false;
  isLive = false;
  isMuted = false;
  renderPhoneMicUi();

  if (notifyServer && wasActive && window.socket && window.socket.connected) {
    window.socket.emit("phone_mic_stop", {});
  }
}

function toggleMute() {
  if (!isLive || !mediaStream) return;
  isMuted = !isMuted;
  mediaStream.getAudioTracks().forEach((track) => {
    track.enabled = !isMuted;
  });
  renderPhoneMicUi();
}

function markLive(activePc) {
  if (pc !== activePc || isLive) return;
  clearTimers();
  isConnecting = false;
  isLive = true;
  renderPhoneMicUi();
  emitGain($("#phone-mic-gain").val() || 1);
  startStatsPolling();
  acquireWakeLock();
}

function connectionFailed(activePc) {
  if (pc !== activePc) return;
  const hadLive = isLive;
  stopMic(true);
  const t = getTranslations();
  notify(hadLive ? t.phoneMicDisconnected : t.phoneMicNoMaster, "is-warning");
}

async function startMic() {
  if (isLive || isConnecting) return;
  if (!isPhoneMicSupported(window)) return;

  // Socket.IO buffers offline emits and would replay a stale offer on reconnect.
  if (!window.socket?.connected) {
    notify(getTranslations().phoneMicDisconnected, "is-warning");
    return;
  }

  isConnecting = true;
  isMuted = false;
  pendingCandidates = [];
  renderPhoneMicUi();

  const request = ++micRequest;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 1,
        sampleRate: OPUS_SAMPLE_RATE,
        latency: 0,
      },
      video: false,
    });
    if (request !== micRequest) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    mediaStream = stream;
  } catch {
    if (request !== micRequest) return;
    stopMic(false);
    notify(getTranslations().phoneMicPermissionDenied, "is-danger");
    return;
  }

  await connectMic();
}

async function connectMic() {
  let activePc;
  try {
    activePc = new RTCPeerConnection({ iceServers: [] });
    pc = activePc;
    mediaStream.getAudioTracks().forEach((track) => {
      track.onended = () => {
        if (pc === activePc) stopMic(true);
      };
      activePc.addTrack(track, mediaStream);
    });

    activePc.onicecandidate = (event) => {
      if (pc !== activePc || !event.candidate || !window.socket) return;
      const candidate =
        typeof event.candidate.toJSON === "function"
          ? event.candidate.toJSON()
          : event.candidate;
      window.socket.emit("phone_mic_ice", { candidate });
    };

    activePc.onconnectionstatechange = () => {
      if (pc !== activePc) return;
      const connState = activePc.connectionState;
      if (connState === "connected") markLive(activePc);
      if (connState === "failed" || connState === "closed") connectionFailed(activePc);
    };

    connectTimer = setTimeout(() => connectionFailed(activePc), CONNECT_TIMEOUT_MS);

    const offer = await activePc.createOffer();
    const mungedOffer = {
      type: offer.type,
      sdp: window.PhoneMicProtocol.mungeOpusSdp(offer.sdp),
    };
    await activePc.setLocalDescription(mungedOffer);
    if (pc !== activePc) return;

    const singer =
      (typeof window.Cookies !== "undefined" && window.Cookies.get("user")) || "";
    const localDesc = activePc.localDescription || mungedOffer;
    window.socket.emit("phone_mic_offer", {
      sdp: { type: localDesc.type, sdp: localDesc.sdp },
      singer,
    });
  } catch {
    if (activePc) return connectionFailed(activePc);
    stopMic(true);
    notify(getTranslations().phoneMicDisconnected, "is-danger");
  }
}

async function handleSignalingAnswer(data) {
  const activePc = pc;
  if (!activePc || !data || !data.sdp) return;
  try {
    await activePc.setRemoteDescription(data.sdp);
    if (pc !== activePc) return;
    const queued = pendingCandidates.splice(0);
    for (const candidate of queued) {
      await window.PhoneMicProtocol.addIceCandidate(activePc, candidate);
    }
  } catch {
    connectionFailed(activePc);
  }
}

async function handleSignalingIce(data) {
  if (!pc || !data || !data.candidate) return;
  if (!pc.remoteDescription || !pc.remoteDescription.type) {
    pendingCandidates.push(data.candidate);
    return;
  }
  await window.PhoneMicProtocol.addIceCandidate(pc, data.candidate);
}

function handleSignalingError(data) {
  const reason = data && data.reason;
  const t = getTranslations();
  stopMic(false);
  notify(reason === "busy" ? t.phoneMicBusy : t.phoneMicNoMaster, "is-warning");
}

function handleSignalingStop() {
  const wasRunning = isLive || isConnecting;
  stopMic(false);
  if (wasRunning) {
    notify(getTranslations().phoneMicDisconnected, "is-warning");
  }
}

function bindSocketEvents() {
  if (socketBound || !window.socket) return;
  socketBound = true;
  window.socket.on("phone_mic_answer", handleSignalingAnswer);
  window.socket.on("phone_mic_ice", handleSignalingIce);
  window.socket.on("phone_mic_error", handleSignalingError);
  window.socket.on("phone_mic_stop", handleSignalingStop);
  window.socket.on("disconnect", () => {
    if (isLive || isConnecting) {
      stopMic(false);
    }
  });
}

function initPhoneMic() {
  const $bar = $("#phone-mic-bar");
  if (!$bar.length) return false;

  if (!isPhoneMicSupported(window)) {
    $bar.addClass("is-hidden");
    return false;
  }

  $bar.removeClass("is-hidden");
  renderPhoneMicUi();

  if (!window.socket && typeof window.connectSocket === "function") {
    window.connectSocket();
  }
  bindSocketEvents();

  $(document).off("click.phonemic", "#phone-mic-toggle");
  $(document).on("click.phonemic", "#phone-mic-toggle", (e) => {
    e.preventDefault();
    if (isLive || isConnecting) {
      stopMic(true);
    } else {
      startMic();
    }
  });

  $(document).off("click.phonemic", "#phone-mic-mute");
  $(document).on("click.phonemic", "#phone-mic-mute", (e) => {
    e.preventDefault();
    toggleMute();
  });

  $(document).off("input.phonemic", "#phone-mic-gain");
  $(document).on("input.phonemic", "#phone-mic-gain", function () {
    emitGain($(this).val());
  });

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && isLive && !wakeLock) {
      acquireWakeLock();
    }
  });

  window.addEventListener("beforeunload", () => {
    if (isLive || isConnecting) {
      stopMic(true);
    }
  });

  return true;
}

$(function () {
  initPhoneMic();
});

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    isPhoneMicSupported,
    initPhoneMic,
    startMic,
    stopMic,
    toggleMute,
    emitGain,
    handleSignalingAnswer,
    handleSignalingIce,
    handleSignalingError,
    handleSignalingStop,
    get state() {
      return {
        get isConnecting() { return isConnecting; },
        get isLive() { return isLive; },
        get isMuted() { return isMuted; },
        get pc() { return pc; },
        get mediaStream() { return mediaStream; },
        set socketBound(v) { socketBound = v; },
      };
    },
  };
}
