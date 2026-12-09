"""Automatic recording: arming starts a run, the end of the sequence stops it."""

import asyncio
import hashlib

from tbctl.config.loader import Loaded
from tbctl.config.models import Sequence
from tbctl.hw.registers_gen import SeqState
from tests.conftest import CONFIGS
from tests.test_redlines import _await_state, node  # noqa: F401


def _inject_sequence(ctx):
    """A half-second sequence named rl_test."""
    model = Sequence.model_validate(
        {
            "name": "rl_test",
            "steps": [
                {"t": 0.0, "set": {"valve.ox_main": "open"}},
                {"t": 0.5, "set": {"valve.ox_main": "close"}},
            ],
            "abort": [{"t": 0.0, "set": {"valve.ox_main": "close"}}],
        }
    )
    ctx.bundle.sequences["rl_test"] = Loaded(
        model, hashlib.sha256(repr(model).encode()).hexdigest(), CONFIGS / "x.yaml"
    )


async def _arm(ctx, name="rl_test"):
    await ctx.sequencer.load(name)
    await ctx.sequencer.arm(name, control_enabled=True)


async def _disarm(ctx):
    """Abort from ARMED (the way to disarm), then reset back to IDLE."""
    await ctx.sequencer.abort()
    await _await_state(ctx, SeqState.ABORTED, timeout=5.0)
    await ctx.sequencer.watch_terminal()
    await ctx.sequencer.reset()


async def test_arm_starts_and_end_stops_recording(node):  # noqa: F811
    ctx = node
    ctx.auto_record.tail_s = 0.2
    _inject_sequence(ctx)
    assert ctx.recorder.active is None

    await _arm(ctx)
    run = ctx.recorder.active
    assert run is not None and run.name == "rl_test" and run.operator == "auto"
    assert ctx.auto_record.run_id == run.run_id

    await ctx.sequencer.fire("rl_test")
    await _await_state(ctx, SeqState.DONE, timeout=5.0)
    await ctx.sequencer.watch_terminal()
    assert ctx.recorder.active is not None  # the tail is still being recorded
    await asyncio.sleep(0.6)
    assert ctx.recorder.active is None
    names = [e["event"] for e in ctx.events.tail(30)]
    assert "run_started" in names and "run_stopped" in names
    assert any(e["event"] == "seq_terminal" and e["state"] == "DONE" for e in ctx.events.tail(30))


async def test_manual_recording_is_left_alone(node):  # noqa: F811
    ctx = node
    ctx.auto_record.tail_s = 0.1
    _inject_sequence(ctx)
    mine = await ctx.recorder.start_run("my_run", "op")

    await _arm(ctx)
    assert ctx.recorder.active.run_id == mine.run_id
    assert ctx.auto_record.run_id is None
    await _disarm(ctx)
    await asyncio.sleep(0.4)
    assert ctx.recorder.active is not None and ctx.recorder.active.run_id == mine.run_id


async def test_disarm_stops_and_rearm_keeps_the_run(node):  # noqa: F811
    ctx = node
    ctx.auto_record.tail_s = 1.0
    _inject_sequence(ctx)
    await _arm(ctx)
    first = ctx.recorder.active.run_id

    # disarm and arm again within the tail: one run, not two
    await _disarm(ctx)
    await _arm(ctx)
    await asyncio.sleep(1.3)
    assert ctx.recorder.active is not None and ctx.recorder.active.run_id == first

    await _disarm(ctx)
    await asyncio.sleep(1.4)
    assert ctx.recorder.active is None


async def test_stopped_by_hand_is_not_stopped_twice(node):  # noqa: F811
    ctx = node
    ctx.auto_record.tail_s = 0.2
    _inject_sequence(ctx)
    await _arm(ctx)
    await ctx.recorder.stop_run()
    await _disarm(ctx)
    await asyncio.sleep(0.5)  # must not raise or start anything
    assert ctx.recorder.active is None
