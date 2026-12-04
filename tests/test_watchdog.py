"""Watchdog configuration + script loader against the mock register file."""

import pytest

from tbctl.config.loader import load_channels
from tbctl.config.models import ChannelMap
from tbctl.hw.ljm_mock import MockDevice
from tbctl.hw.watchdog import (
    apply_safe_outputs,
    configure_watchdog,
    disable_watchdog,
    restore_safe_outputs_after_reset,
)
from tests.conftest import CONFIGS


@pytest.fixture
def rig():
    loaded = load_channels(CONFIGS / "channels.yaml")
    mock = MockDevice(loaded.model)
    mock.open()
    return mock, loaded.model


def test_watchdog_settings(rig):
    mock, chmap = rig
    applied = configure_watchdog(mock, chmap)
    assert applied["WATCHDOG_ENABLE_DEFAULT"] == 1
    assert applied["WATCHDOG_TIMEOUT_S_DEFAULT"] == 5.0
    assert applied["WATCHDOG_DIO_STATE_DEFAULT"] == float(chmap.safe_word())
    # only controlled bits may be driven by the watchdog
    inhibit = int(applied["WATCHDOG_DIO_INHIBIT_DEFAULT"])
    assert inhibit & chmap.controlled_mask() == 0
    assert inhibit & 0xFFFF0000 == 0xFFFF0000
    assert mock.read_name("WATCHDOG_ENABLE_DEFAULT") == 1.0
    disable_watchdog(mock)
    assert mock.read_name("WATCHDOG_ENABLE_DEFAULT") == 0.0


def _hopper_like() -> ChannelMap:
    """Outputs on FIO, EIO, CIO and both DACs; one DAC valve fails open."""
    outs = [
        {"tag": "valve.f", "hw": "FIO0", "kind": "valve", "fail_safe": "closed"},
        {"tag": "valve.e", "hw": "EIO2", "kind": "valve", "fail_safe": "closed"},
        {"tag": "valve.c", "hw": "CIO1", "kind": "valve", "fail_safe": "closed"},
        {
            "tag": "valve.lo",
            "hw": "CIO3",
            "kind": "valve",
            "fail_safe": "closed",
            "open_state": "low",
        },
        {"tag": "valve.d0", "hw": "DAC0", "kind": "valve", "fail_safe": "closed"},
        {"tag": "valve.d1", "hw": "DAC1", "kind": "valve", "fail_safe": "open"},
    ]
    return ChannelMap.model_validate(
        {
            "device": {"ip": "192.168.1.2", "watchdog_timeout_s": 5},
            "rate_groups": {"default": {"rate_hz": 50}},
            "channels": [
                {"tag": "pressure.x", "hw": "AIN0", "kind": "analog_in", "unit": "V"},
                *outs,
            ],
        }
    )


def test_watchdog_covers_cio_and_dacs():
    chmap = _hopper_like()
    mock = MockDevice(chmap)
    mock.open()
    applied = configure_watchdog(mock, chmap)
    safe = chmap.safe_word()
    assert applied["WATCHDOG_DIO_STATE_DEFAULT"] == float(safe & 0xFFFFF)
    inhibit = int(applied["WATCHDOG_DIO_INHIBIT_DEFAULT"])
    assert inhibit & (chmap.controlled_mask() & 0xFFFFF) == 0  # CIO lines driven
    assert inhibit & 0x700000 == 0x700000  # MIO (Mux80) never driven
    assert applied["WATCHDOG_DAC0_ENABLE_DEFAULT"] == 1.0
    assert applied["WATCHDOG_DAC0_DEFAULT"] == 0.0
    assert applied["WATCHDOG_DAC1_ENABLE_DEFAULT"] == 1.0
    assert applied["WATCHDOG_DAC1_DEFAULT"] == 5.0  # fail-open valve on DAC1


def test_watchdog_leaves_unused_dacs_alone(rig):
    mock, chmap = rig  # example config: FIO outputs only
    applied = configure_watchdog(mock, chmap)
    assert applied["WATCHDOG_DAC0_ENABLE_DEFAULT"] == 0.0
    assert applied["WATCHDOG_DAC1_ENABLE_DEFAULT"] == 0.0
    assert "WATCHDOG_DAC0_DEFAULT" not in applied


def test_apply_safe_outputs_drives_safe_image():
    chmap = _hopper_like()
    mock = MockDevice(chmap)
    mock.open()
    # scramble: every output at its non-safe level, a non-output line high
    mock.write_name("DIO_INHIBIT", 0.0)
    mock.write_name("DIO_STATE", float(0xFFFFF))
    mock.write_name("DAC0", 5.0)
    mock.write_name("DAC1", 0.0)
    out = apply_safe_outputs(mock, chmap)
    safe, ctrl = chmap.safe_word(), chmap.controlled_mask()
    assert mock.output_word() & ctrl == safe  # every controlled line at safe level
    assert mock.output_word() & 0x8 == 0x8  # FIO3 (not ours) untouched
    assert mock.read_name("DIO_DIRECTION") == float(ctrl & 0xFFFFF)
    inhibit = int(mock.read_name("DIO_INHIBIT"))
    assert inhibit & 0x700000 == 0x700000  # MIO stays protected
    assert inhibit & (ctrl & 0xFFFFF) == 0
    assert mock.read_name("DAC0") == 0.0
    assert mock.read_name("DAC1") == 5.0
    assert ("DAC1", 5.0) in out["writes"]


def test_apply_safe_outputs_example_config(rig):
    mock, chmap = rig
    apply_safe_outputs(mock, chmap)
    assert mock.output_word() & chmap.controlled_mask() == chmap.safe_word()
    names = [n for n, _ in apply_safe_outputs(mock, chmap)["writes"]]
    assert "DAC0" not in names and "DAC1" not in names


def test_restore_after_reset_only_when_lines_are_inputs():
    chmap = _hopper_like()
    mock = MockDevice(chmap)
    mock.open()
    apply_safe_outputs(mock, chmap)
    # link outage only: directions intact, a hand-set output is left alone
    bit = chmap.bit_index("valve.f")
    mock.write_name("DIO_STATE", float(mock.output_word() & 0xFFFFF | 1 << bit))
    assert restore_safe_outputs_after_reset(mock, chmap) is False
    assert mock.output_word() >> bit & 1 == 1
    # device reset: lines are inputs again -> fail-safe image restored
    mock.write_name("DIO_DIRECTION", 0.0)
    assert restore_safe_outputs_after_reset(mock, chmap) is True
    ctrl = chmap.controlled_mask()
    assert mock.output_word() & ctrl == chmap.safe_word()
    assert mock.read_name("DIO_DIRECTION") == float(ctrl & 0xFFFFF)
