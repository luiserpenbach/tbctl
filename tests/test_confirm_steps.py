"""Confirmation steps: the sequence waits before a step until the operator
confirms (device-side hold), keeps its clock running, and aborts on timeout."""

import asyncio
import hashlib

import pytest
from pydantic import ValidationError

from tbctl.config.loader import Loaded, load_channels
from tbctl.config.models import OUTPUT_READ_NAMES, Sequence, output_word
from tbctl.hw.registers_gen import REG_NAME, SeqError, SeqState
from tbctl.seqtable import HOLD_FLAG, Step, StepTable, TableFormatError
from tbctl.services.compiler import CompileError, compile_sequence
from tbctl.services.sequencer import SequencerError
from tests.conftest import CONFIGS
from tests.test_redlines import _await_state, node  # noqa: F401

SEQ = {
    "name": "cf_test",
    "steps": [
        {"t": 0.0, "set": {"valve.purge": "open"}},
        {
            "t": 0.2,
            "set": {"valve.ox_main": "open"},
            "confirm": {"text": "Purge flow seen?", "timeout_s": 5},
        },
        {"t": 0.5, "set": {"valve.ox_main": "close", "valve.purge": "close"}},
    ],
    "abort": [{"t": 0.0, "set": {"valve.ox_main": "close", "valve.purge": "close"}}],
}


def _chmap():
    return load_channels(CONFIGS / "channels.yaml").model


def _inject(ctx, **changes):
    model = Sequence.model_validate({**SEQ, **changes})
    ctx.bundle.sequences[model.name] = Loaded(
        model, hashlib.sha256(repr(model).encode()).hexdigest(), CONFIGS / "x.yaml"
    )
    return model


def _word(ctx) -> int:
    return output_word(*ctx.iface.read_names(list(OUTPUT_READ_NAMES)))


async def _fire(ctx, name="cf_test"):
    await ctx.sequencer.load(name)
    await ctx.sequencer.arm(name, control_enabled=True)
    await ctx.sequencer.fire(name)


async def _poll(ctx, cond, timeout=5.0):
    """Run the node's 10 Hz sequencer watch until `cond()` holds."""
    for _ in range(int(timeout / 0.05)):
        await ctx.sequencer.watch_terminal()
        if cond():
            return
        await asyncio.sleep(0.05)
    raise AssertionError("condition not reached")


# ------------------------------------------------------------ model / table


def test_model_round_trip_and_rules():
    seq = Sequence.model_validate(SEQ)
    dumped = seq.model_dump(exclude_none=True)
    assert dumped["steps"][1]["confirm"] == {"text": "Purge flow seen?", "timeout_s": 5}
    assert "confirm" not in dumped["steps"][0]
    assert seq.confirm_times() == [0.2]
    with pytest.raises(ValidationError, match="timeout_s"):
        bad = {**SEQ["steps"][1], "confirm": {"text": "x"}}
        Sequence.model_validate({**SEQ, "steps": [SEQ["steps"][0], bad, SEQ["steps"][2]]})
    with pytest.raises(ValidationError, match="abort sequence cannot wait"):
        Sequence.model_validate(
            {**SEQ, "abort": [{**SEQ["abort"][0], "confirm": {"text": "x", "timeout_s": 1}}]}
        )


def test_table_carries_the_hold_flag():
    compiled = compile_sequence(Sequence.model_validate(SEQ), _chmap())
    assert [s.hold for s in compiled.table.steps] == [False, True, False]
    assert compiled.report()["confirm_steps"] == [2]
    raw = compiled.table.pack()
    back = StepTable.unpack(raw)
    assert back == compiled.table
    assert back.steps[1].wire_word & HOLD_FLAG
    assert back.steps[1].dio_word == compiled.table.steps[1].dio_word
    with pytest.raises(TableFormatError, match="abort"):
        StepTable(0, 0, 0, 0, steps=(Step(0, 0),), abort=(Step(0, 0, True),))


def test_igniter_must_be_off_while_waiting():
    seq = Sequence.model_validate(
        {
            **SEQ,
            "steps": [
                {"t": 0.0, "set": {"igniter.main": "on"}},
                {
                    "t": 0.2,
                    "set": {"igniter.main": "off"},
                    "confirm": {"text": "ok?", "timeout_s": 5},
                },
            ],
        }
    )
    with pytest.raises(CompileError, match="igniter is on while the sequence waits"):
        compile_sequence(seq, _chmap())


# ---------------------------------------------------------- simulator runs


async def test_holds_until_confirmed_then_finishes(node):  # noqa: F811
    ctx = node
    _inject(ctx)
    await _fire(ctx)
    await _poll(ctx, lambda: ctx.sequencer.confirm_status() is not None)
    status = ctx.sequencer.confirm_status()
    assert status["step"] == 2 and status["text"] == "Purge flow seen?"
    assert ctx.sequencer.state() == SeqState.RUNNING

    # it really waits, and the clock keeps running
    await asyncio.sleep(0.8)
    await ctx.sequencer.watch_terminal()
    assert ctx.sequencer.state() == SeqState.RUNNING
    assert int(ctx.iface.read_name(REG_NAME["CUR_STEP"])) == 2
    assert int(ctx.iface.read_name(REG_NAME["ELAPSED_MS"])) >= 800
    held_word = _word(ctx)

    result = await ctx.sequencer.confirm()
    assert result["step"] == 2 and result["waited_s"] >= 0.7
    assert ctx.sequencer.confirm_status() is None
    assert _word(ctx) != held_word  # the held step was applied
    await _await_state(ctx, SeqState.DONE, timeout=5.0)

    names = [e["event"] for e in ctx.events.tail(40)]
    assert names.index("seq_confirmed") < names.index("confirm_requested")  # newest first
    confirmed = next(e for e in ctx.events.tail(40) if e["event"] == "seq_confirmed")
    assert confirmed["text"] == "Purge flow seen?" and confirmed["step"] == 2


async def test_times_out_and_aborts(node):  # noqa: F811
    ctx = node
    steps = [dict(s) for s in SEQ["steps"]]
    steps[1] = {**steps[1], "confirm": {"text": "Go?", "timeout_s": 0.4}}
    _inject(ctx, steps=steps)
    await _fire(ctx)
    await _poll(
        ctx, lambda: ctx.sequencer.state() in (SeqState.ABORTING, SeqState.ABORTED), timeout=5.0
    )
    await _await_state(ctx, SeqState.ABORTED, timeout=5.0)
    assert ctx.sequencer.error() == SeqError.HOST_ABORT
    assert "no confirmation within 0.4 s" in ctx.sequencer.abort_note["text"]
    assert any(e["event"] == "confirm_timeout" for e in ctx.events.tail(40))
    assert _word(ctx) == ctx.bundle.channels.model.safe_word()
    await ctx.sequencer.watch_terminal()
    await ctx.sequencer.reset()
    assert ctx.sequencer.abort_note is None


async def test_confirm_refused_when_not_waiting(node):  # noqa: F811
    ctx = node
    _inject(ctx)
    with pytest.raises(SequencerError, match="nothing to confirm"):
        await ctx.sequencer.confirm()
    await ctx.sequencer.load("cf_test")
    await ctx.sequencer.arm("cf_test", control_enabled=True)
    await ctx.sequencer.fire("cf_test")
    with pytest.raises(SequencerError, match="not waiting"):
        await ctx.sequencer.confirm()  # step 2 is 200 ms away
    await ctx.sequencer.abort()
    await _await_state(ctx, SeqState.ABORTED, timeout=5.0)


async def test_abort_while_waiting(node):  # noqa: F811
    ctx = node
    _inject(ctx)
    await _fire(ctx)
    await _poll(ctx, lambda: ctx.sequencer.confirm_status() is not None)
    await ctx.sequencer.abort()
    await _await_state(ctx, SeqState.ABORTED, timeout=5.0)
    await ctx.sequencer.watch_terminal()
    assert ctx.sequencer.confirm_status() is None
    assert int(ctx.iface.read_name(REG_NAME["HOLD"])) == 0
    assert _word(ctx) == ctx.bundle.channels.model.safe_word()


async def test_abort_set_switch_waits_for_the_confirmation(node):  # noqa: F811
    """An abort set activated by the held step (or later) must not become
    active while the sequence still waits."""
    ctx = node
    steps = [dict(s) for s in SEQ["steps"]]
    steps[1] = {**steps[1], "abort_sets": {"burn": "activate"}}
    steps[2] = {**steps[2], "abort_sets": {"burn": "deactivate"}}
    _inject(
        ctx,
        steps=steps,
        abort_sets={"burn": [{"tag": "pressure.chamber", "max": 500.0}]},
    )
    await _fire(ctx)
    await _poll(ctx, lambda: ctx.sequencer.confirm_status() is not None)
    await asyncio.sleep(0.6)  # well past the planned 0.2 s and 0.5 s
    assert ctx.sequencer.redlines.active_sets == []
    await ctx.sequencer.confirm()
    await _poll(ctx, lambda: ctx.sequencer.redlines.active_sets == ["burn"], timeout=2.0)
    await _await_state(ctx, SeqState.DONE, timeout=5.0)


async def test_old_firmware_runs_plain_sequences_only(node, monkeypatch):  # noqa: F811
    ctx = node
    _inject(ctx)
    real = ctx.sequencer._read
    monkeypatch.setattr(
        ctx.sequencer, "_read", lambda name: 2 if name == "INTERP_VERSION" else real(name)
    )
    with pytest.raises(SequencerError, match="confirmation step"):
        await ctx.sequencer.load("cf_test")
    await ctx.sequencer.load("coldflow_v1")  # no confirmation step: still fine
    assert ctx.sequencer.state() == SeqState.LOADED
