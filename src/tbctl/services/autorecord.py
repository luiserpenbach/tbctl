"""Automatic recording around a sequence.

Arming a sequence starts a recording named after it, unless one is already
running (then the operator's own recording is left alone). The recording
stops `tail_s` after the sequence has ended, aborted or been reset, so the
shutdown transient is still in the file. A recording the operator stops or
starts by hand is never touched.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging

from tbctl.services.events import EventLog
from tbctl.services.recorder import Recorder

log = logging.getLogger(__name__)

DEFAULT_TAIL_S = 10.0


class AutoRecord:
    def __init__(self, recorder: Recorder, events: EventLog, tail_s: float = DEFAULT_TAIL_S):
        self._recorder = recorder
        self._events = events
        self.tail_s = tail_s
        self._run_id: str | None = None  # the run this service started
        self._stop_task: asyncio.Task | None = None

    @property
    def run_id(self) -> str | None:
        """Id of the automatic recording that is still running, else None."""
        active = self._recorder.active
        return self._run_id if active and active.run_id == self._run_id else None

    def _cancel_stop(self) -> None:
        if self._stop_task is not None:
            self._stop_task.cancel()
            self._stop_task = None

    async def on_armed(self, sequence: str) -> None:
        """Called when a sequence was armed. Never raises: a recording that
        cannot start must not stand in the way of the sequencer."""
        self._cancel_stop()
        active = self._recorder.active
        if active is not None:
            if active.run_id != self._run_id:
                self._run_id = None  # the operator's recording: hands off
            return
        try:
            run = await self._recorder.start_run(
                sequence, "auto", "Started automatically when the sequence was armed."
            )
        except Exception as e:
            log.exception("automatic recording failed to start")
            self._events.log("auto_record_failed", sequence=sequence, error=str(e))
            self._run_id = None
            return
        self._run_id = run.run_id
        self._events.log(
            "run_started", run_id=run.run_id, name=run.name, operator=run.operator, auto=True
        )

    def on_finished(self) -> None:
        """Called when the sequence ended, aborted or was reset."""
        if self.run_id is None or self._stop_task is not None:
            return
        self._stop_task = asyncio.create_task(self._stop_later(), name="auto-record-stop")

    async def _stop_later(self) -> None:
        try:
            await asyncio.sleep(self.tail_s)
            if self.run_id is None:
                return  # stopped by hand in the meantime
            run = await self._recorder.stop_run()
            self._events.log(
                "run_stopped", run_id=run.run_id, sample_counts=run.sample_counts, auto=True
            )
        except asyncio.CancelledError:
            raise
        except Exception:
            log.exception("automatic recording failed to stop")
        finally:
            if self._stop_task is asyncio.current_task():
                self._stop_task = None
                self._run_id = None

    async def shutdown(self) -> None:
        task = self._stop_task
        self._cancel_stop()
        if task is not None:
            with contextlib.suppress(asyncio.CancelledError):
                await task
