"""Redline watchers: host-side auto-abort on sensor limits.

Armed together with the sequence and disarmed on any terminal state. The
watcher taps the acquisition listener (every ingested block, engineering
units), tracks per-redline violation persistence, and on a trip fires the
sequencer's ABORT — the same always-accepted fastest path as the operator
button — plus an event.

This is deliberately a monitoring layer ABOVE the Lua safety chain: the T7
still enforces heartbeat, igniter guard and the abort table autonomously.
Redline reaction time is bounded by the redline's rate group plus one
stream block (25 ms), which is the right tool for tank overpressure
or wall temperature — not a replacement for the 1 ms Lua guards.

Besides the always-active redlines a sequence can define named abort
sets. Steps of the running sequence activate and deactivate them
(`abort_sets` of a step). Switching is host-side too, from the sample
timestamps relative to the FIRE time, so it is accurate to about one
stream block. The always-active redlines are never switched off.
"""

from __future__ import annotations

import asyncio
import logging
import time
from collections.abc import Awaitable, Callable

import numpy as np

from tbctl.config.models import Redline
from tbctl.services.acquisition import AcquisitionService
from tbctl.services.events import EventLog

log = logging.getLogger(__name__)


class RedlineWatcher:
    def __init__(
        self,
        acq: AcquisitionService,
        events: EventLog,
        abort: Callable[[str], Awaitable[None]],
    ):
        self._acq = acq
        self._events = events
        self._abort = abort
        self._redlines: list[Redline] = []  # always active while armed
        self._sets: dict[str, list[Redline]] = {}
        self._schedule: list[tuple[float, str, bool]] = []  # (t_s after FIRE, set, active)
        self._next = 0  # next schedule entry to apply
        self._t0: float | None = None  # epoch of FIRE, None until the run starts
        # Confirmation steps hold the sequence: planned times (s after FIRE)
        # of the steps that wait, how many were released, and by how much the
        # rest of the schedule is shifted so far.
        self._holds: list[float] = []
        self._released = 0
        self._delay_s = 0.0
        self._active_sets: list[str] = []  # in activation order
        # (set name or None, redline idx) -> epoch of streak start
        self._first_violation: dict[tuple[str | None, int], float] = {}
        self._tripped = False
        self._unsubscribe: Callable[[], None] | None = None
        self._tag_cols: dict[str, tuple[str, int]] = {}  # tag -> (group, column)
        self._abort_task: asyncio.Task | None = None  # keep the trip task alive
        # the condition that aborted the last run; kept after disarm so the
        # operator still sees it, cleared by the next load / arm / reset
        self._last_trip: dict | None = None

    @property
    def armed(self) -> bool:
        return self._unsubscribe is not None

    @property
    def active_redlines(self) -> list[Redline]:
        return list(self._redlines)

    @property
    def active_sets(self) -> list[str]:
        return list(self._active_sets)

    @property
    def last_trip(self) -> dict | None:
        """What aborted the last run (tag, value, limit, set), or None."""
        return dict(self._last_trip) if self._last_trip else None

    def clear_trip(self) -> None:
        self._last_trip = None

    def arm(
        self,
        redlines: list[Redline],
        sets: dict[str, list[Redline]] | None = None,
        schedule: list[tuple[float, str, bool]] | None = None,
        holds: list[float] | None = None,
    ) -> None:
        """Start watching. Called by the sequencer at ARM.

        `redlines` are watched from now on. `sets` / `schedule` are the
        named abort sets and when (seconds after FIRE) each is activated or
        deactivated; no set is active until `start_run` and the first entry.
        """
        self.disarm()
        self._last_trip = None
        sets = sets or {}
        schedule = sorted(schedule or [], key=lambda e: e[0])
        if not redlines and not (sets and schedule):
            return
        self._redlines = list(redlines)
        self._sets = {name: list(limits) for name, limits in sets.items()}
        self._schedule = [e for e in schedule if e[1] in self._sets]
        self._next = 0
        self._t0 = None
        self._holds = sorted(holds or [])
        self._released = 0
        self._delay_s = 0.0
        self._active_sets = []
        self._first_violation = {}
        self._tripped = False
        self._tag_cols = {}
        for ring_name, ring in self._acq.rings.items():
            for col, tag in enumerate(ring.tags):
                self._tag_cols[tag] = (ring_name, col)
        self._unsubscribe = self._acq.add_listener(self._on_block)
        log.info("redlines armed: %s, abort sets: %s", [r.tag for r in redlines], list(self._sets))

    def start_run(self, t0: float | None = None) -> None:
        """The sequence was fired: abort-set switch times count from here."""
        if self.armed:
            self._t0 = time.time() if t0 is None else t0

    def release_hold(self, now: float | None = None) -> None:
        """The operator confirmed the step the sequence was waiting at: the
        rest of the schedule moves back by the time the wait took."""
        if self._t0 is None or self._released >= len(self._holds):
            return
        now = time.time() if now is None else now
        self._delay_s = max(0.0, now - self._t0 - self._holds[self._released])
        self._released += 1

    def _sequence_time(self, elapsed_s: float) -> float:
        """Time on the sequence's own plan: wall time since FIRE without the
        waits for confirmation. It stops just before a step that still waits,
        so nothing scheduled at or after that step is applied early."""
        t = elapsed_s - self._delay_s
        if self._released < len(self._holds) and t >= self._holds[self._released]:
            t = self._holds[self._released] - 1e-6
        return t

    def disarm(self) -> None:
        if self._unsubscribe is not None:
            self._unsubscribe()
            self._unsubscribe = None
            self._redlines = []
            self._sets = {}
            self._schedule = []
            self._next = 0
            self._t0 = None
            self._active_sets = []
            self._first_violation = {}
            log.info("redlines disarmed")

    # -- stream path (event-loop thread, must stay cheap) -------------------

    def _on_block(self, group: str, t: np.ndarray, block: np.ndarray) -> None:
        if self._tripped:
            return
        if self._t0 is not None and len(t):
            self._advance(self._sequence_time(float(t[-1]) - self._t0))
        watched: list[tuple[str | None, int, Redline]] = [
            (None, i, rl) for i, rl in enumerate(self._redlines)
        ]
        for name in self._active_sets:
            watched += [(name, i, rl) for i, rl in enumerate(self._sets[name])]
        for set_name, idx, rl in watched:
            loc = self._tag_cols.get(rl.tag)
            if loc is None or loc[0] != group:
                continue
            key = (set_name, idx)
            values = block[:, loc[1]]
            for k in range(len(values)):
                v = float(values[k])
                violated = (rl.min is not None and v < rl.min) or (
                    rl.max is not None and v > rl.max
                )
                if not violated:
                    self._first_violation.pop(key, None)
                    continue
                start = self._first_violation.setdefault(key, float(t[k]))
                if (float(t[k]) - start) * 1000.0 >= rl.persist_ms:
                    self._trip(rl, v, set_name)
                    return

    def _advance(self, elapsed_s: float) -> None:
        """Apply every abort-set change that is due at `elapsed_s` after FIRE."""
        while self._next < len(self._schedule) and self._schedule[self._next][0] <= elapsed_s:
            t_s, name, on = self._schedule[self._next]
            self._next += 1
            if on == (name in self._active_sets):
                continue
            # a set starts clean, and stops counting when it is left
            self._first_violation = {k: v for k, v in self._first_violation.items() if k[0] != name}
            if on:
                self._active_sets.append(name)
            else:
                self._active_sets.remove(name)
            self._events.log(
                "abort_set_changed",
                set=name,
                active=on,
                t=round(t_s, 3),
                limits=len(self._sets[name]),
            )
            log.info("abort set %r %s (T+%.3f s)", name, "active" if on else "inactive", t_s)

    def _trip(self, rl: Redline, value: float, set_name: str | None = None) -> None:
        self._tripped = True
        limit = f"min {rl.min}" if (rl.min is not None and value < rl.min) else f"max {rl.max}"
        self._last_trip = {
            "tag": rl.tag,
            "value": round(value, 3),
            "limit": limit,
            "persist_ms": rl.persist_ms,
            "set": set_name,
        }
        self._events.log("redline_tripped", **self._last_trip)
        log.error("REDLINE %s = %.3f (%s) — aborting", rl.tag, value, limit)
        reason = f"redline {rl.tag} {limit}"
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            # listener always runs in the loop thread; fallback for direct tests
            asyncio.run(self._abort(reason))
            return
        self._abort_task = loop.create_task(self._abort(reason))

    # -- introspection ------------------------------------------------------

    def status(self) -> dict:
        return {
            "armed": self.armed,
            "tripped": self._tripped,
            "last_trip": self.last_trip,
            "redlines": [
                {"tag": r.tag, "min": r.min, "max": r.max, "persist_ms": r.persist_ms}
                for r in self._redlines
            ],
            "active_sets": list(self._active_sets),
            "abort_sets": {
                name: [
                    {"tag": r.tag, "min": r.min, "max": r.max, "persist_ms": r.persist_ms}
                    for r in limits
                ]
                for name, limits in self._sets.items()
            },
            "time": time.time(),
        }
