import { createRequire } from "node:module";
import $ from "jquery";
import { beforeEach, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
require("../../pikaraoke/static/js/phone-mic-diagnostics-ui.js");

let socket, controls, sample, controller, request, reply;
const event = "phone_mic_diag";
const id = { session_id: "session-1" };

function start() {
  controls = window.PhoneMicDiagnosticsUI.connect({
    pc: {}, stream: {}, socket, onRtt: vi.fn(), onRestoreFailure: vi.fn(),
  });
  socket.on.mock.calls[0][1]({ action: "started", ...id });
}

beforeEach(() => {
  window.$ = $;
  document.body.innerHTML = `<div id="phone-mic-diag-controls" class="is-hidden">
    <button id="phone-mic-ping"></button><span id="phone-mic-ping-result"></span>
    <span id="phone-mic-buffer"></span><span id="phone-mic-diag-log-error"></span></div>`;
  window.pikaraokeConfig = { captureWorkletUrl: "/ktv/static/ping.js" };
  window.translations = {
    phoneMicPingResult: "Acoustic loop: {ms} ms · {hits}/5",
    phoneMicPingRetry: "{hits}/5 detected. Retry.", phoneMicLogError: "Log failed",
    phoneMicPingBusy: "Busy", phoneMicPingCancelled: "Cancelled", phoneMicPingFailed: "Failed",
    phoneMicPingUnavailable: "Unavailable", phoneMicPingMeasuring: "Measuring",
    phoneMicAcousticPing: "Ping", phoneMicCancelPing: "Cancel Ping",
  };
  socket = { connected: true, on: vi.fn(), off: vi.fn(), emit: vi.fn(),
    timeout: () => ({ emitWithAck: () => request }) };
  request = new Promise((resolve) => { reply = resolve; });
  sample = { stop: vi.fn() };
  window.PhoneMicDiag = { startSampler: vi.fn(() => sample) };
  controller = { run: vi.fn(async () => ({ reason: "complete", values_ms: [120, 100, 130, 110] })),
    cancel: vi.fn() };
  window.PhoneMicPing = { supported: () => true, prepare: vi.fn(() => controller) };
});

it("samples one connected session, separates buffer from RTT and flushes the last batch", () => {
  start();
  const receive = socket.on.mock.calls[0][1];
  expect(socket.emit).toHaveBeenCalledWith(event, { action: "start" });
  receive({ action: "started", ...id });
  expect(window.PhoneMicDiag.startSampler).toHaveBeenCalledTimes(1);
  receive({ action: "buffer", ...id, buffer_ms: 105.4 });
  expect($("#phone-mic-buffer").text()).toBe("105 ms");
  receive({ action: "buffer", session_id: "old", buffer_ms: 44 });
  expect($("#phone-mic-buffer").text()).toBe("105 ms");
  receive({ action: "buffer", ...id, buffer_ms: null });
  expect($("#phone-mic-buffer").text()).toBe("—");
  receive({ action: "log_error", ...id });
  expect($("#phone-mic-diag-log-error").text()).toBe("Log failed");
  sample.stop.mockImplementation(() => window.PhoneMicDiag.startSampler.mock.calls[0][0].onBatch([{seq: 4}]));
  controls.stop();
  expect(socket.emit).toHaveBeenCalledWith(event, { action: "samples", ...id, samples: [{seq:4}] });
  expect(socket.off).toHaveBeenCalledWith(event, receive);
  expect($("#phone-mic-diag-controls").hasClass("is-hidden")).toBe(true);
});

it("creates the audio context during the click, awaits the speaker lock and renders the median", async () => {
  start();
  $("#phone-mic-ping").trigger("click");
  expect(window.PhoneMicPing.prepare).toHaveBeenCalledTimes(1);
  expect(controller.run).not.toHaveBeenCalled();
  reply({ ok: true });
  await vi.waitFor(() => expect($("#phone-mic-ping-result").text()).toBe("Acoustic loop: 115 ms · 4/5"));
  expect(socket.emit).toHaveBeenCalledWith(event, { action: "ping_end", ...id,
    result: { reason: "complete", values_ms: [120, 100, 130, 110] } });
});

it("respects mute while an acknowledgement is pending and does not start late tones", async () => {
  start();
  $("#phone-mic-ping").trigger("click");
  controls.setMuted(true);
  reply({ ok: true });
  await request;
  expect(controller.run).not.toHaveBeenCalled();
  expect(controller.cancel).toHaveBeenCalled();
  expect($("#phone-mic-ping").prop("disabled")).toBe(true);
  expect(socket.emit).toHaveBeenCalledWith(event, { action: "ping_end", ...id,
    result: { reason: "cancelled", values_ms: [] } });
});

it("reports misses without inventing a round-trip time", async () => {
  start();
  controller.run.mockResolvedValue({ reason: "complete", values_ms: [94, 102] });
  $("#phone-mic-ping").trigger("click");
  reply({ ok: true });
  await vi.waitFor(() => expect($("#phone-mic-ping-result").text()).toBe("2/5 detected. Retry."));
});

it("releases a prewarmed context if a second phone owns the speaker", async () => {
  start();
  $("#phone-mic-ping").trigger("click");
  reply({ ok: false, reason: "busy" });
  await vi.waitFor(() => expect($("#phone-mic-ping-result").text()).toBe("Busy"));
  expect(controller.cancel).toHaveBeenCalled();
  expect(controller.run).not.toHaveBeenCalled();
});

it("continues sampling on browsers without acoustic Ping support", () => {
  window.PhoneMicPing.supported = () => false;
  start();
  expect($("#phone-mic-ping").prop("disabled")).toBe(true);
  expect($("#phone-mic-ping-result").text()).toBe("Unavailable");
  expect(window.PhoneMicDiag.startSampler).toHaveBeenCalledTimes(1);
});
