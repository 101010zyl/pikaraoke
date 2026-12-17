// Shared by the phone sender and the elected splash player. RTP payload types
// are scoped to a media section, so video or data sections stay untouched.
window.PhoneMicProtocol = (() => {
  const pcm = {
    label: "pcm-48k-v1",
    sampleRate: 48000,
    isPacket: (data) => data instanceof ArrayBuffer && data.byteLength === 4 + 256 * 2,
  };
  const opus = /^a=rtpmap:(\d+)\s+opus\/48000\b/i;
  const fmtp = /^a=fmtp:(\d+)\s+(.*)$/i;

  function configureOpus(section, eol) {
    if (!/^m=audio\b/i.test(section)) return section;
    const lines = section.split(eol);
    const payloads = new Set();
    const parameters = new Map();
    for (const line of lines) {
      const codec = opus.exec(line);
      const params = fmtp.exec(line);
      if (codec) payloads.add(codec[1]);
      if (params) parameters.set(params[1], params[2]);
    }
    if (!payloads.size) return section;

    // Request 10 ms Opus frames without discontinuous silence suppression,
    // while preserving unrelated fmtp flags such as in-band FEC.
    const result = [];
    let wrotePtime = false;
    for (const line of lines) {
      if (/^a=ptime:/i.test(line) || payloads.has(fmtp.exec(line)?.[1])) continue;
      result.push(line);
      const payload = opus.exec(line)?.[1];
      if (!payload) continue;
      if (!wrotePtime) {
        result.push("a=ptime:10");
        wrotePtime = true;
      }
      const options = (parameters.get(payload) || "")
        .split(";")
        .map((token) => token.trim())
        .filter((token) => token && !/^(ptime|minptime|usedtx)\s*=/i.test(token));
      options.push("ptime=10", "minptime=10", "usedtx=0");
      result.push(`a=fmtp:${payload} ${options.join(";")}`);
    }
    return result.join(eol);
  }

  function mungeOpusSdp(sdp) {
    if (typeof sdp !== "string" || !sdp) return sdp;
    const eol = sdp.includes("\r\n") ? "\r\n" : "\n";
    return sdp.split(/(?=^m=)/m).map((section) => configureOpus(section, eol)).join("");
  }

  // A succeeded candidate pair may have passed connectivity checks without
  // carrying media; prefer the transport's active pair over guessing nominees.
  function selectedRtt(stats, transportId) {
    const transport = stats?.get(transportId);
    let selectedId = transport?.selectedCandidatePairId;
    const nominated = [];
    stats?.forEach((report) => {
      if (!transport && report.type === "transport" && report.selectedCandidatePairId) {
        selectedId = report.selectedCandidatePairId;
      }
      if (report.type === "candidate-pair" && report.nominated && report.state === "succeeded") {
        nominated.push(report);
      }
    });
    const pair = selectedId ? stats.get(selectedId) : nominated.length === 1 ? nominated[0] : null;
    return pair?.currentRoundTripTime;
  }

  // A stale candidate from an earlier offer must not abort remaining candidates.
  async function addIceCandidate(peer, candidate) {
    try {
      await peer.addIceCandidate(candidate);
    } catch (error) {
      console.debug("Ignoring unusable phone mic ICE candidate:", error.name);
    }
  }

  function clampGain(value) {
    const maxGain = window.pikaraokeConfig?.phoneMicMaxGain ?? 6;
    return Math.max(0, Math.min(maxGain, value));
  }

  return { pcm, mungeOpusSdp, selectedRtt, addIceCandidate, clampGain };
})();
