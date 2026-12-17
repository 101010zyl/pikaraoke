import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
require("../../pikaraoke/static/js/phone-mic-protocol.js");

const { mungeOpusSdp, selectedRtt, clampGain } = window.PhoneMicProtocol;

describe("phone microphone negotiation protocol", () => {
  it.each(["\n", "\r\n"])("configures only Opus audio sections and preserves %j", (eol) => {
    const offer = [
      "v=0",
      "m=audio 9 UDP/TLS/RTP/SAVPF 111 126",
      "a=ptime:20",
      "a=rtpmap:111 opus/48000/2",
      "a=fmtp:111 minptime=20;useinbandfec=1;usedtx=1",
      "a=rtpmap:126 telephone-event/8000",
      "m=video 9 UDP/TLS/RTP/SAVPF 111",
      "a=fmtp:111 profile-level-id=42e01f",
      "m=audio 9 UDP/TLS/RTP/SAVPF 109",
      "a=rtpmap:109 opus/48000/2",
      "",
    ].join(eol);
    const result = mungeOpusSdp(offer);
    expect(result.split(eol)).toEqual([
      "v=0",
      "m=audio 9 UDP/TLS/RTP/SAVPF 111 126",
      "a=rtpmap:111 opus/48000/2",
      "a=ptime:10",
      "a=fmtp:111 useinbandfec=1;ptime=10;minptime=10;usedtx=0",
      "a=rtpmap:126 telephone-event/8000",
      "m=video 9 UDP/TLS/RTP/SAVPF 111",
      "a=fmtp:111 profile-level-id=42e01f",
      "m=audio 9 UDP/TLS/RTP/SAVPF 109",
      "a=rtpmap:109 opus/48000/2",
      "a=ptime:10",
      "a=fmtp:109 ptime=10;minptime=10;usedtx=0",
      "",
    ]);
    expect(mungeOpusSdp(result)).toBe(result);
  });

  it("leaves other codecs and data-only descriptions untouched", () => {
    const sdp =
      "v=0\r\nm=audio 9 RTP/AVP 0\r\na=ptime:20\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n";
    expect(mungeOpusSdp(sdp)).toBe(sdp);
  });

  it("allows fallback to the next ICE candidate after an invalid one", async () => {
    const peer = { addIceCandidate: vi.fn().mockRejectedValueOnce(new Error("expired")) };
    await window.PhoneMicProtocol.addIceCandidate(peer, { candidate: "stale" });
    await window.PhoneMicProtocol.addIceCandidate(peer, { candidate: "valid" });
    expect(peer.addIceCandidate).toHaveBeenLastCalledWith({ candidate: "valid" });
  });

  it("reports the selected ICE pair and ignores ambiguous fallback candidates", () => {
    const pair = { type: "candidate-pair", state: "succeeded", nominated: true };
    const stats = new Map([["a", { ...pair, currentRoundTripTime: 0.005 }]]);
    expect(selectedRtt(stats)).toBe(0.005);
    stats.set("b", { ...pair, currentRoundTripTime: 1 });
    expect(selectedRtt(stats)).toBeUndefined();
    stats.set("transport", { type: "transport", selectedCandidatePairId: "a" });
    expect(selectedRtt(stats)).toBe(0.005);
  });

  it("clamps gain between silence and the configured ceiling", () => {
    window.pikaraokeConfig = { phoneMicMaxGain: 6 };
    expect(clampGain(-1)).toBe(0);
    expect(clampGain(2.5)).toBe(2.5);
    expect(clampGain(12)).toBe(6);
  });
});
