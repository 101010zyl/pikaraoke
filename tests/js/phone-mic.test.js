// Unit tests for the persistent phone microphone WebRTC sender (phone-mic.js).

import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";
import $ from "jquery";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
require("../../pikaraoke/static/js/phone-mic-protocol.js");
const PHONE_MIC_JS = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "pikaraoke",
  "static",
  "js",
  "phone-mic.js",
);

const BAR_HTML = `
  <div class="phone-mic-bar is-hidden" id="phone-mic-bar">
    <span class="icon" id="phone-mic-icon"><i class="ph ph-microphone-slash"></i></span>
    <span class="tag is-dark" id="phone-mic-status">Off</span>
    <span class="tag is-dark is-hidden" id="phone-mic-rtt"></span>
    <div class="is-hidden" id="phone-mic-live-controls">
      <input id="phone-mic-gain" type="range" min="0" max="6" step="0.05" value="1.25" />
      <output id="phone-mic-gain-value" for="phone-mic-gain">1×</output>
      <button type="button" id="phone-mic-mute">
        <span class="icon"><i class="ph ph-microphone"></i></span>
        <span id="phone-mic-mute-label">Mute</span>
      </button>
    </div>
    <button type="button" id="phone-mic-toggle">
      <span class="icon"><i class="ph ph-microphone"></i></span>
      <span id="phone-mic-toggle-label">Start Mic</span>
    </button>
  </div>
`;

let phoneMic = null;
let socketStub = null;
let notifications = [];
let lastGetUserMediaConstraints = null;
let createdTracks = [];
let createdPcs = [];

function makeSocket() {
  return {
    connected: true,
    emitted: [],
    handlers: {},
    emit(event, ...args) {
      this.emitted.push([event, ...args]);
    },
    on(event, handler) {
      (this.handlers[event] ||= []).push(handler);
    },
    fire(event, ...args) {
      for (const h of this.handlers[event] ?? []) h(...args);
    },
  };
}

class FakePeerConnection {
  constructor(config) {
    this.config = config;
    this.tracks = [];
    this.localDescription = null;
    this.remoteDescription = null;
    this.addedCandidates = [];
    this.connectionState = "new";
    this.closed = false;
    this.onicecandidate = null;
    this.onconnectionstatechange = null;
    createdPcs.push(this);
  }
  addTrack(track, stream) {
    this.tracks.push({ track, stream });
  }
  async createOffer() {
    if (!this.tracks.length) {
      return {
        type: "offer",
        sdp: "v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n",
      };
    }
    return {
      type: "offer",
      sdp: [
        "v=0",
        "m=audio 9 UDP/TLS/RTP/SAVPF 111",
        "a=rtpmap:111 opus/48000/2",
        "a=fmtp:111 minptime=10;useinbandfec=1",
      ].join("\r\n"),
    };
  }
  async setLocalDescription(desc) {
    this.localDescription = desc;
  }
  async setRemoteDescription(desc) {
    this.remoteDescription = desc;
  }
  async addIceCandidate(candidate) {
    this.addedCandidates.push(candidate);
  }
  async getStats() {
    return new Map([
      [
        "pair-1",
        {
          type: "candidate-pair",
          state: "succeeded",
          nominated: true,
          currentRoundTripTime: 0.003,
        },
      ],
    ]);
  }
  close() {
    this.closed = true;
    this.connectionState = "closed";
  }
}

beforeAll(() => {
  window.$ = $;
  window.jQuery = $;
  window.Cookies = { get: () => "SingerOne" };
  window.translations = {
    phoneMicStatusOff: "Off",
    phoneMicStatusConnecting: "Connecting",
    phoneMicStatusLive: "Live",
    phoneMicStatusMuted: "Muted",
    phoneMicStart: "Start Mic",
    phoneMicStop: "Stop",
    phoneMicMute: "Mute",
    phoneMicUnmute: "Unmute",
    phoneMicRtt: "RTT {ms} ms",
    phoneMicNoMaster: "No active splash screen.",
    phoneMicBusy: "All slots in use.",
    phoneMicPermissionDenied: "Permission denied.",
    phoneMicDisconnected: "Mic disconnected.",
  };
  window.showNotification = (msg, category) => {
    notifications.push([msg, category]);
  };
  document.body.innerHTML = BAR_HTML;
  phoneMic = require(PHONE_MIC_JS);
});

beforeEach(() => {
  if (phoneMic) {
    phoneMic.stopMic(false);
    phoneMic.state.socketBound = false;
  }
  document.body.innerHTML = BAR_HTML;
  notifications = [];
  lastGetUserMediaConstraints = null;
  createdTracks = [];
  createdPcs = [];
  socketStub = makeSocket();
  window.socket = socketStub;
  window.pikaraokeConfig = { phoneMicEnabled: true, phoneMicMaxGain: 6 };
  Object.defineProperty(window, "isSecureContext", {
    value: true,
    configurable: true,
  });
  Object.defineProperty(navigator, "mediaDevices", {
    value: {
      async getUserMedia(constraints) {
        lastGetUserMediaConstraints = constraints;
        const track = {
          kind: "audio",
          enabled: true,
          stopped: false,
          onended: null,
          stop() {
            this.stopped = true;
          },
        };
        createdTracks.push(track);
        return {
          getTracks: () => [track],
          getAudioTracks: () => [track],
        };
      },
    },
    configurable: true,
  });
  window.RTCPeerConnection = FakePeerConnection;
});

describe("visibility gates (--enable-phone-mic + window.isSecureContext)", () => {
  it("keeps the UI hidden when --enable-phone-mic is false", () => {
    window.pikaraokeConfig.phoneMicEnabled = false;
    expect(phoneMic.initPhoneMic()).toBe(false);
    expect($("#phone-mic-bar").hasClass("is-hidden")).toBe(true);
  });

  it("keeps the UI hidden over plain HTTP (isSecureContext = false)", () => {
    Object.defineProperty(window, "isSecureContext", {
      value: false,
      configurable: true,
    });
    expect(phoneMic.initPhoneMic()).toBe(false);
    expect($("#phone-mic-bar").hasClass("is-hidden")).toBe(true);
  });

  it("reveals the UI when both the server flag and HTTPS secure context are active", () => {
    expect(phoneMic.initPhoneMic()).toBe(true);
    expect($("#phone-mic-bar").hasClass("is-hidden")).toBe(false);
  });
});

describe("low-latency capture and WebRTC lifecycle", () => {
  it("does not acquire the microphone or queue offers while disconnected", async () => {
    socketStub.connected = false;
    phoneMic.initPhoneMic();
    await phoneMic.startMic();
    expect(lastGetUserMediaConstraints).toBeNull();
    expect(socketStub.emitted).toHaveLength(0);
    expect(notifications).toContainEqual(["Mic disconnected.", "is-warning"]);
  });

  it("disables browser voice DSP, munges 10ms Opus SDP, buffers early ICE, and toggles mute", async () => {
    phoneMic.initPhoneMic();

    await phoneMic.startMic();

    expect(lastGetUserMediaConstraints).toEqual({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 1,
        sampleRate: 48000,
        latency: 0,
      },
      video: false,
    });

    expect(createdPcs.length).toBe(1);
    const pc = createdPcs[0];
    expect(pc.config).toEqual({ iceServers: [] });

    const offerEmit = socketStub.emitted.find(([e]) => e === "phone_mic_offer");
    expect(offerEmit).toBeTruthy();
    expect(offerEmit[1].singer).toBe("SingerOne");
    expect(offerEmit[1].sdp.sdp).toContain("ptime=10;minptime=10;usedtx=0");
    expect(offerEmit[1].sdp.sdp).toContain("a=ptime:10");

    // Early trickle ICE arriving before answer is buffered until remoteDescription lands.
    await phoneMic.handleSignalingIce({ candidate: { candidate: "c1" } });
    expect(pc.addedCandidates.length).toBe(0);

    await phoneMic.handleSignalingAnswer({
      sdp: { type: "answer", sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111" },
    });
    expect(pc.addedCandidates).toEqual([{ candidate: "c1" }]);

    // Transition to connected -> Live UI, initial gain emitted, RTT badge populated.
    pc.connectionState = "connected";
    pc.onconnectionstatechange();
    expect(phoneMic.state.isLive).toBe(true);
    expect($("#phone-mic-status").text()).toBe("Live");
    expect(socketStub.emitted).toContainEqual(["phone_mic_gain", { gain: 1.25 }]);

    await Promise.resolve();
    await Promise.resolve();
    expect($("#phone-mic-rtt").text()).toBe("RTT 3 ms");

    $("#phone-mic-gain").val(4.5).trigger("input");
    expect(socketStub.emitted).toContainEqual(["phone_mic_gain", { gain: 4.5 }]);
    expect($("#phone-mic-gain-value").text()).toBe("4.5×");

    phoneMic.toggleMute();
    expect(createdTracks[0].enabled).toBe(false);
    expect($("#phone-mic-status").text()).toBe("Muted");
    phoneMic.toggleMute();
    expect(createdTracks[0].enabled).toBe(true);

    phoneMic.stopMic(true);
    expect(createdTracks[0].stopped).toBe(true);
    expect(pc.closed).toBe(true);
    expect(socketStub.emitted).toContainEqual(["phone_mic_stop", {}]);
  });

  it("cleans up and notifies on server busy error", async () => {
    phoneMic.initPhoneMic();
    await phoneMic.startMic();

    socketStub.fire("phone_mic_error", { reason: "busy" });
    expect(phoneMic.state.isConnecting).toBe(false);
    expect(createdTracks[0].stopped).toBe(true);
    expect(notifications).toContainEqual(["All slots in use.", "is-warning"]);
  });
});
