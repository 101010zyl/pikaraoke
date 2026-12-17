"""Paired PCM and RTP telemetry and acoustic probes for the optional phone mic."""

import json
import logging
import os
import stat
import tempfile
import time
import uuid
from collections import deque
from collections.abc import Callable
from dataclasses import dataclass, field
from math import ceil
from pathlib import Path
from statistics import median
from threading import RLock
from typing import BinaryIO

EVENT = "phone_mic_diag"
LOG_BYTES = 10 * 1024 * 1024
BATCH_LIMIT = 12  # Ten half-second samples plus timer jitter at the upload boundary.
BUFFER_WINDOW_MS = 5000
PING_LEASE_SECONDS = 10
TAIL_SECONDS = 3
MAX_DRAINING = 4
PHONE_FIELDS = ("tx_pps", "send_queue_ms", "rtt_ms")
SPLASH_FIELDS = (
    "rx_pps",
    "jitter_ms",
    "lost_packets",
    "dropped_packets",
    "concealed_samples",
    "buffer_ms",
    "target_buffer_ms",
    "min_buffer_ms",
    "sample_rate_hz",
    "base_latency_ms",
    "output_latency_ms",
)


def _valid_measurement(value: object) -> bool:
    """All times, rates and interval counts are nonnegative. Exclude JSON booleans."""
    return type(value) in (float, int) and 0 <= value < 2**53


def _open_log(path: Path) -> BinaryIO:
    flags = os.O_WRONLY | os.O_APPEND | os.O_CREAT
    flags |= getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    stream = os.fdopen(os.open(path, flags, 0o600), "ab")
    info = os.fstat(stream.fileno())
    if not stat.S_ISREG(info.st_mode) or (
        hasattr(os, "getuid")
        and (info.st_uid != os.getuid() or info.st_nlink != 1 or info.st_mode & 0o077)
    ):
        stream.close()
        raise OSError("Phone mic log must be a private regular file owned by this user")
    return stream


def _append_rows(rows: list[dict]) -> None:
    """Append complete JSONL records and retain one bounded backup."""
    path = Path(tempfile.gettempdir()) / "pikaraoke_phone_mic_diag.jsonl"
    payload = "".join(json.dumps(row, separators=(",", ":")) + "\n" for row in rows).encode()
    with _open_log(path) as stream:
        current_size = os.fstat(stream.fileno()).st_size
        if not current_size or current_size + len(payload) <= LOG_BYTES:
            stream.write(payload)
            return
    path.replace(path.with_suffix(".jsonl.1"))
    with _open_log(path) as stream:
        stream.write(payload)


@dataclass
class Measurement:
    """State for one continuous pairing, with independent sample clocks for each side."""

    phone: str
    master: str
    session_id: str = field(default_factory=lambda: uuid.uuid4().hex)
    started: float = field(default_factory=time.monotonic)
    last_seq: dict[str, int] = field(default_factory=lambda: {"phone": -1, "splash": -1})
    last_sample_ms: dict[str, float] = field(default_factory=lambda: {"phone": -1, "splash": -1})
    buffer_window: deque[tuple[float, float]] = field(default_factory=lambda: deque(maxlen=12))
    ping_deadline: float = 0
    log_failed: bool = False

    def samples(self, role: str, batch: list) -> list[dict]:
        """Keep one copy of each sample and compute the receiver's last five seconds."""
        accepted = []
        fields = PHONE_FIELDS if role == "phone" else SPLASH_FIELDS
        for row in batch:
            if not isinstance(row, dict):
                continue
            seq, elapsed = row.get("seq"), row.get("t_ms")
            if not (
                type(seq) is int
                and self.last_seq[role] < seq < 2**53
                and _valid_measurement(elapsed)
                and elapsed >= self.last_sample_ms[role]
            ):
                continue
            clean = {key: row[key] if _valid_measurement(row.get(key)) else None for key in fields}
            self.last_seq[role] = seq
            self.last_sample_ms[role] = elapsed
            if role == "splash":
                cutoff = elapsed - BUFFER_WINDOW_MS
                while self.buffer_window and self.buffer_window[0][0] <= cutoff:
                    self.buffer_window.popleft()
                if clean["buffer_ms"] is not None:
                    self.buffer_window.append((elapsed, clean["buffer_ms"]))
            accepted.append({"seq": seq, "t_ms": elapsed, **clean})
        return accepted

    def buffer_summary(self) -> dict:
        """Summarize the current receiver window, including gaps in its sample clock."""
        values = sorted(value for _, value in self.buffer_window)
        return {
            "t_ms": self.last_sample_ms["splash"],
            "window_ms": BUFFER_WINDOW_MS,
            "count": len(values),
            "p50_ms": median(values) if values else None,
            "p95_ms": values[ceil(0.95 * len(values)) - 1] if values else None,
        }


class PhoneMicDiagnostics:
    """Route measurements only within an active phone/master pairing."""

    def __init__(self, emit: Callable):
        self.emit = emit
        self.sessions: dict[str, Measurement] = {}
        self.draining: dict[str, tuple[Measurement, float]] = {}
        self.lock = RLock()

    def _write(self, session: Measurement, kind: str, role: str, rows: list[dict]) -> None:
        now = time.monotonic()
        meta = {
            "session_id": session.session_id,
            "event": kind,
            "source": role,
            "server_elapsed_ms": round((now - session.started) * 1000, 2),
            "server_time_ms": time.time_ns() // 1_000_000,
        }
        try:
            _append_rows([{**meta, **row} for row in rows])
        except OSError as exc:
            if not session.log_failed:
                logging.warning("Cannot write phone microphone diagnostics: %s", exc)
                self.emit(
                    EVENT,
                    {"action": "log_error", "session_id": session.session_id},
                    room=session.phone,
                )
                session.log_failed = True

    def _start(self, phone: str, master: str) -> None:
        session = self.sessions.get(phone)
        if session is None:
            session = Measurement(phone, master)
            self.sessions[phone] = session
            started = {"action": "started", "session_id": session.session_id, "phone_sid": phone}
            self.emit(EVENT, started, room=phone)
            self.emit(EVENT, started, room=master)
            self._write(session, "start", "server", [{}])

    def _end_ping(self, session: Measurement, reason: str, values: list) -> None:
        session.ping_deadline = 0
        self._write(
            session,
            "ping_end",
            "phone",
            [
                {
                    "reason": reason,
                    "values_ms": values,
                    "hits": len(values),
                    "median_ms": (
                        median(values) if reason == "complete" and len(values) >= 3 else None
                    ),
                }
            ],
        )

    def _expire(self, now: float) -> None:
        for session in self.sessions.values():
            if 0 < session.ping_deadline <= now:
                self._end_ping(session, "timeout", [])
        for phone, (_, deadline) in list(self.draining.items()):
            if now >= deadline:
                del self.draining[phone]

    def revoke_master_tails(self, master: str | None) -> None:
        """A master losing its seat also loses pending receiver flushes."""
        with self.lock:
            for phone, (session, _) in list(self.draining.items()):
                if session.master == master:
                    del self.draining[phone]

    def close(self, phone: str, reason: str) -> None:
        """Finish immediately, allowing one in-flight receiver batch after a clean phone stop."""
        with self.lock:
            self._expire(time.monotonic())
            self.draining.pop(phone, None)
            session = self.sessions.pop(phone, None)
            if session is None:
                return
            if session.ping_deadline:
                self._end_ping(session, "cancelled", [])
            self._write(
                session,
                "end",
                "server",
                [{"reason": reason, "interrupted": reason != "phone_stop"}],
            )
            if reason == "phone_stop":
                if len(self.draining) >= MAX_DRAINING:
                    self.draining.pop(next(iter(self.draining)))
                self.draining[phone] = (session, time.monotonic() + TAIL_SECONDS)

    def _samples(self, session: Measurement, role: str, batch: object, final: bool) -> None:
        if not isinstance(batch, list) or len(batch) > BATCH_LIMIT:
            return
        rows = session.samples(role, batch)
        if not rows:
            return
        self._write(session, "sample", role, rows)
        if role != "splash":
            return
        summary = session.buffer_summary()
        self._write(session, "buffer_summary", role, [summary])
        if final:
            self.draining.pop(session.phone, None)
            return
        self.emit(
            EVENT,
            {
                "action": "buffer",
                "session_id": session.session_id,
                "buffer_ms": summary["p50_ms"],
            },
            room=session.phone,
        )

    def _ping(self, session: Measurement, data: dict) -> dict:
        if data["action"] == "ping_start":
            if any(s.master == session.master and s.ping_deadline for s in self.sessions.values()):
                return {"ok": False, "reason": "busy"}
            session.ping_deadline = time.monotonic() + PING_LEASE_SECONDS
            self._write(session, "ping_start", "phone", [{}])
            return {"ok": True}
        result = data.get("result")
        if session.ping_deadline and isinstance(result, dict):
            reason, values = result.get("reason"), result.get("values_ms")
            if (
                reason in ("complete", "cancelled", "unsupported", "failed")
                and isinstance(values, list)
                and len(values) <= 5
                and all(_valid_measurement(value) and value <= 500 for value in values)
            ):
                self._end_ping(session, reason, values)
                return {"ok": True}
        return {"ok": False, "reason": "unavailable"}

    def handle(self, sid: str, master: str | None, pairings: dict, data: dict) -> dict | None:
        """Derive sender role from the current socket and check the generation on each batch."""
        is_master = sid == master
        phone = data.get("phone_sid") if is_master else sid
        if master is None or not isinstance(phone, str):
            return {"ok": False, "reason": "unavailable"}
        with self.lock:
            self._expire(time.monotonic())
            action = data.get("action")
            if pairings.get(phone) != master:
                tail = self.draining.get(phone)
                if (
                    is_master
                    and action == "samples"
                    and tail
                    and tail[0].master == sid
                    and tail[0].session_id == data.get("session_id")
                ):
                    self._samples(tail[0], "splash", data.get("samples"), final=True)
                    return None
                return {"ok": False, "reason": "unavailable"}
            if action == "start" and not is_master:
                self._start(phone, master)
                return None
            session = self.sessions.get(phone)
            if (
                not session
                or session.master != master
                or session.session_id != data.get("session_id")
            ):
                return {"ok": False, "reason": "unavailable"}
            if action == "samples":
                self._samples(
                    session, "splash" if is_master else "phone", data.get("samples"), final=False
                )
            elif not is_master and action in ("ping_start", "ping_end"):
                return self._ping(session, data)
            return None
