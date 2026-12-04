"""T7 hardware watchdog configuration (spec §6, safety layer 2).

If ALL communication with the T7 stops (node dead, Lua dead, cable pulled
after the Lua also died), the hardware watchdog forces the controlled DIO
lines to their fail-safe image after `watchdog_timeout_s`. This is the
backstop below the Lua heartbeat abort; the hardwired E-stop sits below
both, outside software.

Verified on the bench by killing the Lua script while ARMED (§10.3).

WATCHDOG_* register names are resolved by LJM from ljm_constants.json; the
fail-safe image comes from the channel map (never hardcoded).
"""

from __future__ import annotations

import logging

from tbctl.config.models import DAC_ON_VOLTS, DAC_OUTPUT_BITS, DIO_OUTPUT_MASK, ChannelMap
from tbctl.hw.ljm_iface import DeviceInterface

log = logging.getLogger(__name__)

# Grace period before the watchdog starts enforcing after (re)enable/boot.
# Keep this SHORT: §10.3 test 4 showed the watchdog never fired within the
# test window with a 10 s delay (the T7 was still in grace when comm resumed,
# which resets the timer). 3 s is ample for the node to begin polling.
STARTUP_DELAY_S = 3.0


def configure_watchdog(iface: DeviceInterface, chmap: ChannelMap) -> dict:
    """Program the watchdog defaults; returns the applied settings."""
    safe_word = chmap.safe_word()
    controlled = chmap.controlled_mask()
    # DIO part of the output word only (bits 0-19); MIO and above inhibited
    inhibit32 = (0xFFFFFFFF & ~DIO_OUTPUT_MASK) | (chmap.dio_inhibit() & DIO_OUTPUT_MASK)
    timeout_s = chmap.device.watchdog_timeout_s
    dac_settings: list[tuple[str, float]] = []
    for dac, bit in DAC_OUTPUT_BITS.items():
        used = bool(controlled >> bit & 1)
        dac_settings.append((f"WATCHDOG_{dac}_ENABLE_DEFAULT", 1.0 if used else 0.0))
        if used:
            volts = DAC_ON_VOLTS if safe_word >> bit & 1 else 0.0
            dac_settings.append((f"WATCHDOG_{dac}_DEFAULT", volts))

    settings: list[tuple[str, float]] = [
        ("WATCHDOG_ENABLE_DEFAULT", 0),  # disable while (re)configuring
        ("WATCHDOG_TIMEOUT_S_DEFAULT", float(timeout_s)),
        ("WATCHDOG_STARTUP_DELAY_S_DEFAULT", STARTUP_DELAY_S),
        ("WATCHDOG_DIO_ENABLE_DEFAULT", 1),
        ("WATCHDOG_DIO_STATE_DEFAULT", float(safe_word & DIO_OUTPUT_MASK)),
        ("WATCHDOG_DIO_INHIBIT_DEFAULT", float(inhibit32)),
        # outputs stay outputs
        ("WATCHDOG_DIO_DIRECTION_DEFAULT", float(controlled & DIO_OUTPUT_MASK)),
        *dac_settings,
        ("WATCHDOG_RESET_ENABLE_DEFAULT", 0),  # set outputs, do not reboot the device
        ("WATCHDOG_ENABLE_DEFAULT", 1),
    ]
    for name, value in settings:
        iface.write_name(name, value)
    applied = {name: value for name, value in settings}
    log.info(
        "watchdog armed: timeout %ds, safe_word=0x%06X, controlled=0x%06X",
        timeout_s,
        safe_word,
        controlled,
    )
    return applied


def disable_watchdog(iface: DeviceInterface) -> None:
    iface.write_name("WATCHDOG_ENABLE_DEFAULT", 0)
    log.info("watchdog disabled")


# DIO_STATE bits 20-22 are MIO0-2 (Mux80 address lines): always inhibited
MIO_INHIBIT = 0x700000


def apply_safe_outputs(iface: DeviceInterface, chmap: ChannelMap) -> dict:
    """Drive every configured output to its fail-safe level at node start.

    Until a sequence is LOADed the Lua leaves the line directions alone, so a
    never-used line is still an input: its 100 kOhm pull-up reads 1 and the
    status shows e.g. a valve "open" that nothing drives. This makes the
    controlled lines outputs at the safe level (the same image the abort
    table and the watchdog use) and puts the DACs of DAC outputs at their
    safe voltage. Only call it while the sequencer is IDLE.

    DIO_INHIBIT is left at ~controlled | MIO, which keeps the bulk writes off
    every line tbctl does not own (the Lua rewrites it at LOAD).
    """
    safe = chmap.safe_word()
    controlled = chmap.controlled_mask()
    dio_ctrl = controlled & DIO_OUTPUT_MASK
    inhibit = (DIO_OUTPUT_MASK & ~dio_ctrl) | MIO_INHIBIT
    writes: list[tuple[str, float]] = []
    if dio_ctrl:
        writes += [
            ("DIO_INHIBIT", float(inhibit)),
            # state first: a line switched to output starts at the safe level
            ("DIO_STATE", float(safe & DIO_OUTPUT_MASK)),
            ("DIO_DIRECTION", float(dio_ctrl)),
            ("DIO_STATE", float(safe & DIO_OUTPUT_MASK)),
        ]
    for dac, bit in DAC_OUTPUT_BITS.items():
        if controlled >> bit & 1:
            writes.append((dac, DAC_ON_VOLTS if safe >> bit & 1 else 0.0))
    for name, value in writes:
        iface.write_name(name, value)
    log.info("outputs set to fail-safe image 0x%06X (controlled 0x%06X)", safe, controlled)
    return {"safe_word": safe, "controlled": controlled, "writes": writes}


def restore_safe_outputs_after_reset(iface: DeviceInterface, chmap: ChannelMap) -> bool:
    """After a stream restart: if the T7 rebooted (its controlled DIO lines
    are inputs again), drive the fail-safe image like at node start. A mere
    link outage leaves the directions alone and returns False, so outputs
    the operator set by hand while IDLE are not touched then. Call only
    while the sequencer is IDLE."""
    dio_ctrl = chmap.controlled_mask() & DIO_OUTPUT_MASK
    if dio_ctrl:
        direction = int(iface.read_name("DIO_DIRECTION"))
        if direction & dio_ctrl == dio_ctrl:
            return False
    else:
        return False
    log.warning("T7 outputs were reset (DIO lines are inputs): restoring fail-safe image")
    apply_safe_outputs(iface, chmap)
    return True
