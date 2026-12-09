"""Sequence variables: a step's wait can name a variable; times stay resolved."""

import pytest
from pydantic import ValidationError

from tbctl.config.models import Sequence

BASE = {
    "name": "v",
    "variables": {"ox_lead": 0.05},
    "steps": [
        {"t": 0.0, "set": {"valve.ox_main": "open"}},
        {"t": 0.05, "set": {"valve.fuel_main": "open"}, "wait": "ox_lead"},
        {"t": 1.0, "set": {"valve.ox_main": "close", "valve.fuel_main": "close"}},
    ],
    "abort": [{"t": 0.0, "set": {"valve.ox_main": "close"}}],
}


def _with(**changes):
    return {**BASE, **changes}


def test_variable_wait_accepted_and_round_trips():
    seq = Sequence.model_validate(BASE)
    dumped = seq.model_dump(exclude_none=True)
    assert dumped["variables"] == {"ox_lead": 0.05}
    assert dumped["steps"][1]["wait"] == "ox_lead"
    assert "wait" not in dumped["steps"][0]
    assert Sequence.model_validate(dumped) == seq


def test_no_variables_keeps_old_form():
    plain = {k: v for k, v in BASE.items() if k != "variables"}
    plain["steps"] = [{k: v for k, v in s.items() if k != "wait"} for s in BASE["steps"]]
    dumped = Sequence.model_validate(plain).model_dump(exclude_none=True)
    assert "variables" not in dumped
    assert all("wait" not in s for s in dumped["steps"])


def test_changed_variable_without_times_is_rejected():
    with pytest.raises(ValidationError, match="wait is 50 ms but variable 'ox_lead' is 80 ms"):
        Sequence.model_validate(_with(variables={"ox_lead": 0.08}))


def test_unknown_variable_and_bad_names():
    with pytest.raises(ValidationError, match="'ox_lead' is not defined"):
        Sequence.model_validate(_with(variables={}))
    with pytest.raises(ValidationError, match="variable name"):
        Sequence.model_validate(_with(variables={"ox_lead": 0.05, "2bad": 1.0}))
    with pytest.raises(ValidationError, match="must be 0"):
        Sequence.model_validate(_with(variables={"ox_lead": 0.05, "neg": -1.0}))


def test_first_step_wait_counts_from_start():
    seq = _with(
        steps=[
            {"t": 0.05, "set": {"valve.ox_main": "open"}, "wait": "ox_lead"},
            {"t": 1.0, "set": {"valve.ox_main": "close"}},
        ]
    )
    Sequence.model_validate(seq)
