"""Directed WebRTC phone microphone signaling tests.

Signaling rides over Socket.IO exclusively between a paired singer phone and
the currently elected master splash screen, gated on --enable-phone-mic.
"""

import json
import os
import stat
from unittest.mock import MagicMock

import pytest
from flask import Flask, render_template
from flask_socketio import SocketIO

from pikaraoke.lib import phone_mic_diagnostics as diag
from pikaraoke.routes import socket_events
from pikaraoke.routes.socket_events import (
    MAX_PHONE_MIC_GAIN,
    MAX_PHONE_MICS,
    setup_socket_events,
)
from pikaraoke.routes.splash import splash_bp
from tests.conftest import StubAdminAuth, make_route_app

SAMPLE_OFFER = {"type": "offer", "sdp": "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n"}
SAMPLE_ANSWER = {"type": "answer", "sdp": "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n"}
SAMPLE_ICE = {"candidate": "candidate:1 1 UDP 2122252543 192.168.1.20 51234 typ host"}


@pytest.fixture(autouse=True)
def reset_signaling_state():
    """Clear module-level splash election and phone mic session state per test."""
    yield
    socket_events.splash_connections.clear()
    socket_events.master_splash_id = None
    socket_events.splash_liveness.clear()
    socket_events.splash_last_playback.clear()
    socket_events.watch_connections.clear()
    socket_events.phone_mic_sessions.clear()


def make_app(*, enable_phone_mic: bool = True, admin: bool = False):
    """Build a minimal Socket.IO test app with a stubbed Karaoke instance."""
    app = Flask(__name__)
    app.config["SECRET_KEY"] = "test"
    app.config["ADMIN_AUTH"] = StubAdminAuth(admin)

    karaoke = MagicMock()
    karaoke.enable_phone_mic = enable_phone_mic
    karaoke.playback_controller.playback_id = None
    karaoke.playback_controller.now_playing_position = None
    karaoke.url = "http://test"
    karaoke.network_info = {}
    app.config["KARAOKE_INSTANCE"] = karaoke

    socketio = SocketIO(app, async_mode="threading")
    setup_socket_events(socketio)
    return app, socketio, karaoke


def register_splash(socketio, app, *, make_master: bool = False):
    """Connect a splash client, optionally electing it master via an idle beacon."""
    before = set(socket_events.splash_connections)
    client = socketio.test_client(app)
    client.emit("register_splash")
    sid = (set(socket_events.splash_connections) - before).pop()
    if make_master:
        client.emit("playback_position", 0.0, None)
        assert socket_events.master_splash_id == sid
    client.get_received()
    return client, sid


def events_named(client, name: str) -> list[dict]:
    """Filter received Socket.IO messages on a test client by event name."""
    return [msg for msg in client.get_received() if msg["name"] == name]


class TestFeatureGate:
    """Nothing in the phone mic surface responds unless --enable-phone-mic was passed."""

    def test_offer_is_ignored_when_disabled(self):
        app, socketio, _ = make_app(enable_phone_mic=False)
        master, _ = register_splash(socketio, app, make_master=True)
        phone = socketio.test_client(app)

        phone.emit("phone_mic_offer", {"sdp": SAMPLE_OFFER, "singer": "Alice"})

        assert events_named(master, "phone_mic_offer") == []
        assert events_named(phone, "phone_mic_error") == []
        assert socket_events.phone_mic_sessions == {}


@pytest.mark.parametrize("diagnostics", [False, True])
def test_diagnostics_keep_automatic_transport_and_isolate_cached_scripts(diagnostics):
    app = make_route_app(splash_bp, [("/logo", "images.logo"), ("/qr", "images.qrcode")])
    flags = {"phone_mic_enabled": True, "phone_mic_diagnostics": diagnostics}
    with app.test_request_context():
        phone = render_template("base.html", **flags)
        player = render_template(
            "splash.html", blank_page=True, bg_video_urls=[], hostap_info="", **flags
        )

    assert 'id="phone-mic-toggle"' in phone
    assert 'id="phone-mic-fast"' not in phone
    assert ('id="phone-mic-ping"' in phone) == diagnostics
    suffix = "?mic=diagnostics" if diagnostics else ""
    assert f'phone-mic.js{suffix}"' in phone
    assert f'phone-mic-capture-worklet.js{suffix}"' in phone
    assert f'splash.js{suffix}"' in player
    assert f'phone-mic-playback-worklet.js{suffix}"' in player


class TestDirectedSignaling:
    """Offers, answers, ICE, and gain flow strictly between paired phone and master."""

    def test_offer_without_master_returns_no_master_error(self):
        app, socketio, _ = make_app(enable_phone_mic=True)
        register_splash(socketio, app, make_master=False)
        phone = socketio.test_client(app)

        phone.emit("phone_mic_offer", {"sdp": SAMPLE_OFFER, "singer": "Alice"})

        errors = events_named(phone, "phone_mic_error")
        assert len(errors) == 1
        assert errors[0]["args"][0] == {"reason": "no_master"}
        assert socket_events.phone_mic_sessions == {}

    def test_offer_and_answer_route_only_between_phone_and_master(self):
        app, socketio, _ = make_app(enable_phone_mic=True)
        master, _ = register_splash(socketio, app, make_master=True)
        slave, _ = register_splash(socketio, app, make_master=False)
        phone_a = socketio.test_client(app)
        phone_b = socketio.test_client(app)

        phone_a.emit("phone_mic_offer", {"sdp": SAMPLE_OFFER, "singer": "Alice"})

        master_offers = events_named(master, "phone_mic_offer")
        assert len(master_offers) == 1
        payload = master_offers[0]["args"][0]
        phone_a_sid = payload["phone_sid"]
        assert payload["sdp"] == SAMPLE_OFFER
        assert payload["singer"] == "Alice"
        assert events_named(slave, "phone_mic_offer") == []
        assert events_named(phone_b, "phone_mic_offer") == []

        # Slave attempting to answer is dropped.
        slave.emit("phone_mic_answer", {"phone_sid": phone_a_sid, "sdp": SAMPLE_ANSWER})
        assert events_named(phone_a, "phone_mic_answer") == []

        # Master answering an unpaired client sid is dropped.
        master.emit("phone_mic_answer", {"phone_sid": "unpaired-sid", "sdp": SAMPLE_ANSWER})
        assert events_named(phone_b, "phone_mic_answer") == []

        # Master answering the paired phone succeeds and reaches only phone_a.
        master.emit("phone_mic_answer", {"phone_sid": phone_a_sid, "sdp": SAMPLE_ANSWER})
        answers = events_named(phone_a, "phone_mic_answer")
        assert len(answers) == 1
        assert answers[0]["args"][0] == {"sdp": SAMPLE_ANSWER}
        assert events_named(phone_b, "phone_mic_answer") == []

    def test_ice_and_gain_relay_bidirectionally_between_paired_peers(self):
        app, socketio, _ = make_app(enable_phone_mic=True)
        master, _ = register_splash(socketio, app, make_master=True)
        slave, _ = register_splash(socketio, app, make_master=False)
        phone = socketio.test_client(app)

        phone.emit("phone_mic_offer", {"sdp": SAMPLE_OFFER, "singer": "Bob"})
        phone_sid = events_named(master, "phone_mic_offer")[0]["args"][0]["phone_sid"]

        phone.emit("phone_mic_ice", {"candidate": SAMPLE_ICE})
        master_ice = events_named(master, "phone_mic_ice")
        assert len(master_ice) == 1
        assert master_ice[0]["args"][0] == {"phone_sid": phone_sid, "candidate": SAMPLE_ICE}
        assert events_named(slave, "phone_mic_ice") == []

        master.emit("phone_mic_ice", {"phone_sid": phone_sid, "candidate": SAMPLE_ICE})
        phone_ice = events_named(phone, "phone_mic_ice")
        assert len(phone_ice) == 1
        assert phone_ice[0]["args"][0] == {"candidate": SAMPLE_ICE}

        # Gain is clamped to [0.0, MAX_PHONE_MIC_GAIN] and NaN is rejected.
        phone.emit("phone_mic_gain", {"gain": 4.5})
        phone.emit("phone_mic_gain", {"gain": 12.0})
        phone.emit("phone_mic_gain", {"gain": "NaN"})
        gains = events_named(master, "phone_mic_gain")
        assert [g["args"][0] for g in gains] == [
            {"phone_sid": phone_sid, "gain": 4.5},
            {"phone_sid": phone_sid, "gain": MAX_PHONE_MIC_GAIN},
        ]

    def test_capacity_limit_refuses_excess_concurrent_mics(self):
        app, socketio, _ = make_app(enable_phone_mic=True)
        master, _ = register_splash(socketio, app, make_master=True)
        active_phones = []
        for idx in range(MAX_PHONE_MICS):
            client = socketio.test_client(app)
            client.emit("phone_mic_offer", {"sdp": SAMPLE_OFFER, "singer": f"S{idx}"})
            active_phones.append(client)
        assert len(events_named(master, "phone_mic_offer")) == MAX_PHONE_MICS

        extra = socketio.test_client(app)
        extra.emit("phone_mic_offer", {"sdp": SAMPLE_OFFER, "singer": "Overflow"})
        errors = events_named(extra, "phone_mic_error")
        assert len(errors) == 1
        assert errors[0]["args"][0] == {"reason": "busy"}

        # An already-paired phone renegotiating is permitted.
        active_phones[0].emit("phone_mic_offer", {"sdp": SAMPLE_OFFER, "singer": "S0"})
        assert len(events_named(master, "phone_mic_offer")) == 1


class TestLifecycleAndMasterFailover:
    """Pairings tear down cleanly on stop, disconnect, or loss of master seat."""

    def test_phone_stop_and_disconnect_notify_master(self):
        app, socketio, _ = make_app(enable_phone_mic=True)
        master, _ = register_splash(socketio, app, make_master=True)
        phone_a = socketio.test_client(app)
        phone_b = socketio.test_client(app)

        phone_a.emit("phone_mic_offer", {"sdp": SAMPLE_OFFER})
        phone_b.emit("phone_mic_offer", {"sdp": SAMPLE_OFFER})
        offers = events_named(master, "phone_mic_offer")
        sid_a = offers[0]["args"][0]["phone_sid"]
        sid_b = offers[1]["args"][0]["phone_sid"]

        phone_a.emit("phone_mic_stop", {})
        stops = events_named(master, "phone_mic_stop")
        assert len(stops) == 1
        assert stops[0]["args"][0] == {"phone_sid": sid_a}
        assert sid_a not in socket_events.phone_mic_sessions

        phone_b.disconnect()
        stops = events_named(master, "phone_mic_stop")
        assert len(stops) == 1
        assert stops[0]["args"][0] == {"phone_sid": sid_b}
        assert socket_events.phone_mic_sessions == {}

    def test_master_displacement_tears_down_active_phone_mics(self):
        app, socketio, karaoke = make_app(enable_phone_mic=True)
        karaoke.playback_controller.playback_id = "PB1"
        master_a, sid_a = register_splash(socketio, app)
        master_a.emit("playback_position", 5.0, "PB1")
        assert socket_events.master_splash_id == sid_a

        phone = socketio.test_client(app)
        phone.emit("phone_mic_offer", {"sdp": SAMPLE_OFFER, "singer": "Alice"})
        assert len(socket_events.phone_mic_sessions) == 1
        master_a.get_received()

        # Song advances and a second live splash takes the master seat.
        karaoke.playback_controller.playback_id = "PB2"
        master_b, sid_b = register_splash(socketio, app)
        master_b.emit("playback_position", 1.0, "PB2")
        assert socket_events.master_splash_id == sid_b

        assert events_named(master_a, "splash_role")[0]["args"][0] == "slave"
        phone_stops = events_named(phone, "phone_mic_stop")
        assert len(phone_stops) == 1
        assert phone_stops[0]["args"][0] == {"reason": "master_changed"}
        assert socket_events.phone_mic_sessions == {}

    def test_master_disconnect_notifies_paired_phone(self):
        app, socketio, _ = make_app(enable_phone_mic=True)
        master, _ = register_splash(socketio, app, make_master=True)
        phone = socketio.test_client(app)
        phone.emit("phone_mic_offer", {"sdp": SAMPLE_OFFER})
        assert len(socket_events.phone_mic_sessions) == 1

        master.disconnect()

        phone_stops = events_named(phone, "phone_mic_stop")
        assert len(phone_stops) == 1
        assert phone_stops[0]["args"][0] == {"reason": "master_disconnected"}
        assert socket_events.phone_mic_sessions == {}


@pytest.fixture
def measured_room(monkeypatch):
    app, socketio, karaoke = make_app()
    karaoke.enable_phone_mic_diagnostics = True
    master, _ = register_splash(socketio, app, make_master=True)
    rows = []
    monkeypatch.setattr(diag, "_append_rows", rows.extend)

    def connect():
        phone = socketio.test_client(app)
        phone.emit("phone_mic_offer", {"sdp": SAMPLE_OFFER})
        sid = events_named(master, "phone_mic_offer")[0]["args"][0]["phone_sid"]
        phone.emit(diag.EVENT, {"action": "start"})
        started = events_named(phone, diag.EVENT)[0]["args"][0]
        assert started == events_named(master, diag.EVENT)[0]["args"][0]
        return phone, sid, started["session_id"]

    return master, connect, rows


def test_diag_needs_both_flags_and_pairing(monkeypatch):
    app, socketio, karaoke = make_app()
    writer = MagicMock()
    monkeypatch.setattr(diag, "_append_rows", writer)
    master, _ = register_splash(socketio, app, make_master=True)
    phone = socketio.test_client(app)
    karaoke.enable_phone_mic_diagnostics = True
    phone.emit(diag.EVENT, {"action": "start"})
    phone.emit("phone_mic_offer", {"sdp": SAMPLE_OFFER})
    karaoke.enable_phone_mic_diagnostics = False
    phone.emit(diag.EVENT, {"action": "start"})
    karaoke.enable_phone_mic_diagnostics = True
    karaoke.enable_phone_mic = False
    phone.emit(diag.EVENT, {"action": "start"})
    assert events_named(master, diag.EVENT) == []
    assert events_named(phone, diag.EVENT) == []
    writer.assert_not_called()


def test_diag_batches_whitelist_and_median(measured_room):
    master, connect, rows = measured_room
    phone, sid, session = connect()
    other, _, other_session = connect()
    data = {"action": "samples", "session_id": session, "phone_sid": sid}
    other.emit(diag.EVENT, {**data, "samples": [{"seq": 0, "t_ms": 0, "tx_pps": 99}]})
    master.emit(diag.EVENT, {**data, "session_id": other_session, "samples": []})
    samples = [
        {"seq": 0, "t_ms": 0, "buffer_ms": 200},
        {"seq": 1, "t_ms": 500, "buffer_ms": 90, "audio": "private"},
        {"seq": 2, "t_ms": 5000, "buffer_ms": 110, "sample_rate_hz": 48000},
    ]
    master.emit(diag.EVENT, {**data, "samples": samples})
    master.emit(diag.EVENT, {**data, "samples": samples})  # replay
    assert events_named(phone, diag.EVENT)[0]["args"][0]["buffer_ms"] == 100
    assert events_named(other, diag.EVENT) == []
    saved = [row for row in rows if row["event"] == "sample"]
    assert len(saved) == 3 and saved[-1]["sample_rate_hz"] == 48000
    assert all("audio" not in row and row["source"] == "splash" for row in saved)
    assert saved[0]["jitter_ms"] is None
    summary = rows[-1]
    assert summary["event"] == "buffer_summary" and summary["count"] == 2
    assert summary["p50_ms"] == 100 and summary["p95_ms"] == 110
    phone.emit(diag.EVENT, {**data, "samples": [{"seq": 0, "t_ms": 100, "tx_pps": 50}] * 15})
    phone.emit(diag.EVENT, {**data, "samples": [{"seq": 0, "t_ms": 100, "tx_pps": 70}]})
    assert rows[-1]["source"] == "phone" and rows[-1]["tx_pps"] == 70


def test_diag_invalid_samples_do_not_advance_clocks_or_pollute_stats(measured_room):
    master, connect, rows = measured_room
    phone, sid, session = connect()
    samples = [
        {"seq": True, "t_ms": 500},
        {"seq": 0, "t_ms": -1},
        {"seq": 0, "t_ms": 500, "buffer_ms": 12, "dropped_packets": 0},
        {"seq": 1, "t_ms": 499, "buffer_ms": 200},
        {
            "seq": 1,
            "t_ms": 1000,
            "buffer_ms": -5,
            "rx_pps": True,
            "lost_packets": 2**53,
            "jitter_ms": "unknown",
            "dropped_packets": 2,
        },
    ]
    master.emit(
        diag.EVENT,
        {"action": "samples", "phone_sid": sid, "session_id": session, "samples": samples},
    )
    first, second = [row for row in rows if row["event"] == "sample"]
    assert first["seq"] == 0 and first["dropped_packets"] == 0
    assert second["seq"] == 1 and second["dropped_packets"] == 2
    for key in ("buffer_ms", "rx_pps", "lost_packets", "jitter_ms"):
        assert second[key] is None
    assert events_named(phone, diag.EVENT)[0]["args"][0]["buffer_ms"] == 12


def test_diag_ping_serialized_and_aborts_on_master_disconnect(measured_room):
    master, connect, rows = measured_room
    phone_a, _, session_a = connect()
    phone_b, _, session_b = connect()
    probe_a = {"action": "ping_start", "session_id": session_a}
    probe_b = {"action": "ping_start", "session_id": session_b}
    assert phone_a.emit(diag.EVENT, probe_a, callback=True) == {"ok": True}
    assert phone_b.emit(diag.EVENT, probe_b, callback=True)["reason"] == "busy"
    result = {"values_ms": [80, 85, 90], "reason": "complete"}
    phone_a.emit(diag.EVENT, {**probe_a, "action": "ping_end", "result": result})
    assert rows[-1]["values_ms"] == [80, 85, 90]
    assert rows[-1]["median_ms"] == 85 and rows[-1]["hits"] == 3
    assert phone_b.emit(diag.EVENT, probe_b, callback=True) == {"ok": True}
    master.disconnect()
    assert [row["reason"] for row in rows if row["event"] == "ping_end"] == [
        "complete",
        "cancelled",
    ]
    assert all(
        row["reason"] == "master_disconnected" and row["interrupted"]
        for row in rows
        if row["event"] == "end"
    )


def test_diag_ping_lease_expires_without_interfering_with_next_phone(measured_room, monkeypatch):
    _, connect, rows = measured_room
    phone_a, _, session_a = connect()
    phone_b, _, session_b = connect()
    now = diag.time.monotonic()
    monkeypatch.setattr(diag.time, "monotonic", lambda: now)
    phone_a.emit(diag.EVENT, {"action": "ping_start", "session_id": session_a})
    now += diag.PING_LEASE_SECONDS
    ack = phone_b.emit(diag.EVENT, {"action": "ping_start", "session_id": session_b}, callback=True)
    assert ack == {"ok": True}
    assert rows[-2]["session_id"] == session_a and rows[-2]["reason"] == "timeout"


def test_diag_expired_ping_is_logged_as_timeout_even_if_next_event_is_stop(
    measured_room, monkeypatch
):
    _, connect, rows = measured_room
    phone, _, session = connect()
    now = diag.time.monotonic()
    monkeypatch.setattr(diag.time, "monotonic", lambda: now)
    phone.emit(diag.EVENT, {"action": "ping_start", "session_id": session})
    now += diag.PING_LEASE_SECONDS
    phone.emit("phone_mic_stop", {})
    assert [row["reason"] for row in rows if row["event"] == "ping_end"] == ["timeout"]
    assert rows[-1]["reason"] == "phone_stop"


def test_diag_graceful_stop_accepts_one_authorized_splash_tail(measured_room):
    master, connect, rows = measured_room
    phone, sid, session = connect()
    data = {"action": "samples", "phone_sid": sid, "session_id": session}
    phone.emit("phone_mic_stop", {})
    assert rows[-1]["reason"] == "phone_stop" and not rows[-1]["interrupted"]
    master.emit(diag.EVENT, {**data, "samples": [{"seq": 0, "t_ms": 2000, "buffer_ms": 21}]})
    master.emit(diag.EVENT, {**data, "samples": [{"seq": 1, "t_ms": 2500}]})
    assert [row["seq"] for row in rows if row["event"] == "sample"] == [0]
    assert rows[-1]["event"] == "buffer_summary" and rows[-1]["p50_ms"] == 21
    assert events_named(phone, diag.EVENT) == []


def test_diag_expired_splash_tail_cannot_write_samples(measured_room, monkeypatch):
    master, connect, rows = measured_room
    phone, sid, session = connect()
    now = diag.time.monotonic()
    monkeypatch.setattr(diag.time, "monotonic", lambda: now)
    phone.emit("phone_mic_stop", {})
    now += diag.TAIL_SECONDS
    master.emit(
        diag.EVENT,
        {
            "action": "samples",
            "phone_sid": sid,
            "session_id": session,
            "samples": [{"seq": 0, "t_ms": 500, "buffer_ms": 8}],
        },
    )
    assert rows[-1]["event"] == "end"


def test_diag_new_offer_invalidates_old_measurement(measured_room):
    master, connect, rows = measured_room
    phone, sid, old = connect()
    phone.emit("phone_mic_offer", {"sdp": SAMPLE_OFFER})
    assert rows[-1]["reason"] == "replaced"
    phone.emit(diag.EVENT, {"action": "start"})
    session = events_named(phone, diag.EVENT)[0]["args"][0]["session_id"]
    assert old != session
    master.emit(
        diag.EVENT,
        {
            "action": "samples",
            "phone_sid": sid,
            "session_id": old,
            "samples": [{"seq": 0, "t_ms": 2000}],
        },
    )
    assert rows[-1]["event"] == "start" and rows[-1]["session_id"] == session
    phone.disconnect()
    assert rows[-1]["reason"] == "phone_disconnected" and rows[-1]["interrupted"]


def test_diag_disk_error_keeps_audio_pair(measured_room, monkeypatch):
    master, connect, _ = measured_room
    phone, sid, session = connect()
    monkeypatch.setattr(diag, "_append_rows", MagicMock(side_effect=OSError("disk full")))
    phone.emit(
        diag.EVENT,
        {"action": "samples", "session_id": session, "samples": [{"seq": 0, "t_ms": 100}]},
    )
    assert events_named(phone, diag.EVENT)[0]["args"][0]["action"] == "log_error"
    phone.emit("phone_mic_gain", {"gain": 1.5})
    assert events_named(master, "phone_mic_gain")[0]["args"][0]["phone_sid"] == sid


def test_diag_private_jsonl_rotates_without_losing_lines(tmp_path, monkeypatch):
    monkeypatch.setattr(diag.tempfile, "gettempdir", lambda: str(tmp_path))
    monkeypatch.setattr(diag, "LOG_BYTES", 28)
    for seq in range(5):
        diag._append_rows([{"seq": seq}])
    path = tmp_path / "pikaraoke_phone_mic_diag.jsonl"
    assert [json.loads(line) for line in path.read_text().splitlines()] == [{"seq": 4}]
    backup = path.with_suffix(".jsonl.1")
    assert [json.loads(line) for line in backup.read_text().splitlines()] == [
        {"seq": 2},
        {"seq": 3},
    ]
    if os.name == "posix":
        assert stat.S_IMODE(path.stat().st_mode) == stat.S_IMODE(backup.stat().st_mode) == 0o600


def test_diag_elected_replacement_cannot_submit_for_old_peer(monkeypatch):
    app, socketio, karaoke = make_app()
    karaoke.enable_phone_mic_diagnostics = True
    rows = []
    monkeypatch.setattr(diag, "_append_rows", rows.extend)
    old_master, _ = register_splash(socketio, app)
    karaoke.playback_controller.playback_id = "first"
    old_master.emit("playback_position", 0.0, "first")
    phone = socketio.test_client(app)
    phone.emit("phone_mic_offer", {"sdp": SAMPLE_OFFER})
    phone.emit(diag.EVENT, {"action": "start"})
    started = events_named(phone, diag.EVENT)[0]["args"][0]
    new_master, _ = register_splash(socketio, app)
    karaoke.playback_controller.playback_id = "second"
    new_master.emit("playback_position", 0.0, "second")
    batch = {**started, "action": "samples", "samples": [{"seq": 0, "t_ms": 1}]}
    old_master.emit(diag.EVENT, batch)
    new_master.emit(diag.EVENT, batch)
    assert rows[-1]["event"] == "end" and rows[-1]["reason"] == "master_changed"


def test_diag_old_master_cannot_flush_tail_after_regaining_seat(monkeypatch):
    app, socketio, karaoke = make_app()
    karaoke.enable_phone_mic_diagnostics = True
    rows = []
    monkeypatch.setattr(diag, "_append_rows", rows.extend)
    first, _ = register_splash(socketio, app)
    second, _ = register_splash(socketio, app)
    karaoke.playback_controller.playback_id = "one"
    first.emit("playback_position", 0.0, "one")
    phone = socketio.test_client(app)
    phone.emit("phone_mic_offer", {"sdp": SAMPLE_OFFER})
    phone.emit(diag.EVENT, {"action": "start"})
    started = events_named(phone, diag.EVENT)[0]["args"][0]
    phone.emit("phone_mic_stop", {})
    karaoke.playback_controller.playback_id = "two"
    second.emit("playback_position", 0.0, "two")
    karaoke.playback_controller.playback_id = "three"
    first.emit("playback_position", 0.0, "three")
    first.emit(
        diag.EVENT,
        {**started, "action": "samples", "samples": [{"seq": 0, "t_ms": 500, "buffer_ms": 10}]},
    )
    assert rows[-1]["event"] == "end" and rows[-1]["reason"] == "phone_stop"
