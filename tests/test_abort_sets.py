"""Named abort sets: schema, switching by sequence steps, always-active redlines."""

import asyncio
import hashlib

import pytest
from pydantic import ValidationError

from tbctl.config.loader import Loaded, load_channels
from tbctl.config.models import Sequence, cross_validate_sequence
from tbctl.hw.registers_gen import SeqState
from tbctl.services.compiler import compile_sequence
from tests.conftest import CONFIGS

BASE = {
    "name": "sets_test",
    "steps": [
        {"t": 0.0, "set": {"valve.ox_main": "open"}, "abort_sets": {"low": "activate"}},
        {"t": 1.0, "abort_sets": {"low": "deactivate", "high": "activate"}},
        {"t": 6.0, "set": {"valve.ox_main": "close"}},
    ],
    "abort": [{"t": 0.0, "set": {"valve.ox_main": "close"}}],
    "abort_sets": {
        "low": [{"tag": "pressure.chamber", "max": 8.0, "persist_ms": 40}],
        "high": [{"tag": "pressure.chamber", "max": 20.0, "persist_ms": 40}],
    },
}

# ------------------------------------------------------------------- schema


def test_step_may_only_switch_the_set():
    seq = Sequence.model_validate(BASE)
    assert seq.steps[1].set == {}
    assert seq.abort_set_schedule() == [
        (0.0, "low", True),
        (1.0, "low", False),
        (1.0, "high", True),
    ]


def test_empty_step_rejected():
    with pytest.raises(ValidationError, match="needs `set` and/or `abort_sets`"):
        Sequence.model_validate({**BASE, "steps": [{"t": 0.0}]})


def test_undefined_set_rejected():
    bad = {**BASE, "steps": [{"t": 0.0, "abort_sets": {"nope": "activate"}}]}
    with pytest.raises(ValidationError, match="abort set 'nope' is not defined"):
        Sequence.model_validate(bad)


def test_abort_sequence_cannot_switch_sets():
    step = {"t": 0.0, "set": {"valve.ox_main": "close"}, "abort_sets": {"low": "activate"}}
    bad = {**BASE, "abort": [step]}
    with pytest.raises(ValidationError, match="cannot switch abort sets"):
        Sequence.model_validate(bad)


def test_deactivate_needs_an_earlier_activate():
    bad = {**BASE, "steps": [{"t": 0.0, "abort_sets": {"low": "deactivate"}}]}
    with pytest.raises(ValidationError, match="no earlier step activated it"):
        Sequence.model_validate(bad)


def test_set_name_and_tags_checked():
    with pytest.raises(ValidationError, match="abort set name"):
        Sequence.model_validate({**BASE, "abort_sets": {"bad name": []}})
    chmap = load_channels(CONFIGS / "channels.yaml").model
    seq = Sequence.model_validate(
        {**BASE, "abort_sets": {**BASE["abort_sets"], "low": [{"tag": "valve.ox_main", "max": 1}]}}
    )
    assert any("abort_sets[low][0]" in e for e in cross_validate_sequence(seq, chmap))


def test_switch_only_step_keeps_the_output_word():
    chmap = load_channels(CONFIGS / "channels.yaml").model
    compiled = compile_sequence(Sequence.model_validate(BASE), chmap)
    steps = compiled.table.steps
    assert [s.t_ms for s in steps] == [0, 1000, 6000]
    assert steps[1].dio_word == steps[0].dio_word  # nothing switched on the device


# ------------------------------------------------------------------ runtime


@pytest.fixture
async def node(tmp_path):
    from tbctl.node import build_context

    ctx = build_context(CONFIGS, sim=True, data_dir=tmp_path / "runs", log_dir=tmp_path / "logs")
    ctx.iface.open()
    await ctx.acq.start()
    yield ctx
    await ctx.sequencer.shutdown()
    await ctx.acq.stop()
    ctx.iface.close()


def _inject(ctx, **overrides):
    model = Sequence.model_validate({**BASE, **overrides})
    ctx.bundle.sequences[model.name] = Loaded(
        model, hashlib.sha256(repr(model).encode()).hexdigest(), CONFIGS / "x.yaml"
    )


async def _await_state(ctx, want, timeout=5.0):
    end = asyncio.get_event_loop().time() + timeout
    while ctx.sequencer.state() != want:
        assert asyncio.get_event_loop().time() < end, f"stuck at {ctx.sequencer.state().name}"
        await asyncio.sleep(0.02)


async def _armed(ctx, chamber):
    ctx.iface.sim_set("pressure.chamber", chamber, noise_sigma_eu=0.0)
    await asyncio.sleep(0.3)
    await ctx.sequencer.load("sets_test")
    await ctx.sequencer.arm("sets_test", control_enabled=True)
    assert ctx.sequencer.redlines.armed


async def test_no_set_is_active_before_fire(node):
    ctx = node
    _inject(ctx)
    await _armed(ctx, chamber=12.0)  # above "low", but nothing fired yet
    await asyncio.sleep(0.4)
    assert ctx.sequencer.state() == SeqState.ARMED
    assert ctx.sequencer.redlines.active_sets == []
    await ctx.sequencer.abort()


async def test_first_set_trips_after_fire(node):
    ctx = node
    _inject(ctx)
    await _armed(ctx, chamber=12.0)
    await ctx.sequencer.fire("sets_test")
    await _await_state(ctx, SeqState.ABORTED, timeout=3.0)
    trip = next(e for e in ctx.events.tail(20) if e["event"] == "redline_tripped")
    assert trip["set"] == "low" and "max 8.0" in trip["limit"]


async def test_step_switches_the_active_set(node):
    ctx = node
    _inject(ctx)
    await _armed(ctx, chamber=5.0)
    await ctx.sequencer.fire("sets_test")
    await asyncio.sleep(1.5)  # past the switch at T+1.0 s
    assert ctx.sequencer.redlines.active_sets == ["high"]
    changes = [
        (e["set"], e["active"]) for e in ctx.events.tail(30) if e["event"] == "abort_set_changed"
    ]
    assert sorted(changes) == [("high", True), ("low", False), ("low", True)]

    ctx.iface.sim_set("pressure.chamber", 12.0, noise_sigma_eu=0.0)  # over "low" only
    await asyncio.sleep(0.5)
    assert ctx.sequencer.state() == SeqState.RUNNING

    ctx.iface.sim_set("pressure.chamber", 30.0, noise_sigma_eu=0.0)  # over "high"
    await _await_state(ctx, SeqState.ABORTED, timeout=3.0)
    trip = next(e for e in ctx.events.tail(20) if e["event"] == "redline_tripped")
    assert trip["set"] == "high"


async def test_always_active_limits_survive_a_switch(node):
    ctx = node
    _inject(ctx, redlines=[{"tag": "pressure.chamber", "max": 15.0, "persist_ms": 40}])
    await _armed(ctx, chamber=5.0)
    await ctx.sequencer.fire("sets_test")
    await asyncio.sleep(1.5)
    assert ctx.sequencer.redlines.active_sets == ["high"]
    ctx.iface.sim_set("pressure.chamber", 17.0, noise_sigma_eu=0.0)  # under "high", over always
    await _await_state(ctx, SeqState.ABORTED, timeout=3.0)
    trip = next(e for e in ctx.events.tail(20) if e["event"] == "redline_tripped")
    assert trip["set"] is None and "max 15.0" in trip["limit"]


async def test_two_sets_can_be_active_together(node):
    ctx = node
    steps = [
        {"t": 0.0, "set": {"valve.ox_main": "open"}, "abort_sets": {"high": "activate"}},
        {"t": 0.5, "abort_sets": {"low": "activate"}},
        {"t": 6.0, "set": {"valve.ox_main": "close"}},
    ]
    _inject(ctx, steps=steps)
    await _armed(ctx, chamber=5.0)
    await ctx.sequencer.fire("sets_test")
    await asyncio.sleep(1.0)
    assert ctx.sequencer.redlines.active_sets == ["high", "low"]
    ctx.iface.sim_set("pressure.chamber", 12.0, noise_sigma_eu=0.0)  # over "low", under "high"
    await _await_state(ctx, SeqState.ABORTED, timeout=3.0)
    trip = next(e for e in ctx.events.tail(20) if e["event"] == "redline_tripped")
    assert trip["set"] == "low"
