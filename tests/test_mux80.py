"""AIN16-127 only exist with a Mux80: `device.mux80` must say one is fitted."""

from __future__ import annotations

import pytest
from pydantic import ValidationError

from tbctl.config.models import ChannelMap, ConnectorMap, cross_validate_connectors, needs_mux80


def _chmap(mux80: bool | None, **ch) -> ChannelMap:
    device = {"ip": "192.168.10.20", "watchdog_timeout_s": 5}
    if mux80 is not None:
        device["mux80"] = mux80
    channel = {"tag": "pressure.a", "kind": "analog_in", "unit": "bar", "hw": "AIN0", **ch}
    return ChannelMap.model_validate(
        {"device": device, "rate_groups": {"default": {"rate_hz": 50}}, "channels": [channel]}
    )


@pytest.mark.parametrize(
    ("pin", "expected"),
    [("AIN0", False), ("AIN13", False), ("AIN14", False), ("AIN15", False), ("AIN16", True),
     ("AIN48", True), ("AIN127", True), ("FIO3", False), ("DAC0", False), (None, False)],
)  # fmt: skip
def test_needs_mux80(pin, expected):
    assert needs_mux80(pin) is expected


def test_base_inputs_need_no_mux80():
    assert _chmap(None, hw="AIN13").device.mux80 is False
    _chmap(False, hw="AIN2", negative_ch="AIN3")


@pytest.mark.parametrize(
    "ch", [{"hw": "AIN48"}, {"hw": "AIN16"}, {"hw": "AIN48", "negative_ch": "AIN56"}]
)
def test_extended_input_refused_without_mux80(ch):
    with pytest.raises(ValidationError, match="needs a Mux80"):
        _chmap(None, **ch)
    with pytest.raises(ValidationError, match="mux80: true"):
        _chmap(False, **ch)


def test_extended_input_accepted_with_mux80():
    assert _chmap(True, hw="AIN48", negative_ch="AIN56").channels[0].hw == "AIN48"


def test_thermocouple_on_extended_input_refused_without_mux80():
    with pytest.raises(ValidationError, match=r"temp.a: AIN49 needs a Mux80"):
        _chmap(False, tag="temp.a", kind="thermocouple_k", unit="degC", hw="AIN49")


def test_connector_pins_checked_against_the_device():
    cmap = ConnectorMap.model_validate(
        {"connectors": {"SEN-1": "AIN3", "SEN-A1": "AIN48", "VLV-1": "FIO0"}}
    )
    errors = cross_validate_connectors(cmap, _chmap(False))
    assert len(errors) == 1 and "'SEN-A1'" in errors[0] and "AIN48" in errors[0]
    assert cross_validate_connectors(cmap, _chmap(True)) == []
