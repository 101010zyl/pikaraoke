"""Directed WebRTC phone microphone signaling tests.

Signaling rides over Socket.IO exclusively between a paired singer phone and
the currently elected master splash screen, gated on --enable-phone-mic.
"""

from unittest.mock import MagicMock

import pytest
from flask import Flask
from flask_socketio import SocketIO

from pikaraoke.routes import socket_events
from pikaraoke.routes.socket_events import (
    MAX_PHONE_MIC_GAIN,
    MAX_PHONE_MICS,
    setup_socket_events,
)
from tests.conftest import StubAdminAuth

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
