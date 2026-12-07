"""Minimal ctypes binding to Pico's libps3000a (official package, /opt/picoscope/lib).

Only what the valve-timing measurements need: open/close, unit info, analog
channels, digital port, block capture with a simple trigger, readout.
"""

from __future__ import annotations

import ctypes as C
import time

import numpy as np

LIB = C.CDLL("/opt/picoscope/lib/libps3000a.so")

PICO_OK = 0
PICO_POWER_SUPPLY_NOT_CONNECTED = 0x11A
PICO_USB3_0_DEVICE_NON_USB3_0_PORT = 0x11E

# enums (ps3000aApi.h)
CH = {"A": 0, "B": 1, "C": 2, "D": 3}
EXTERNAL = 4
DIGITAL_PORT0 = 0x80  # D0-D7
DIGITAL_PORT1 = 0x81  # D8-D15
COUPLING_DC = 1
RANGES = {0.01: 0, 0.02: 1, 0.05: 2, 0.1: 3, 0.2: 4, 0.5: 5, 1: 6, 2: 7, 5: 8, 10: 9, 20: 10}
RANGE_V = {v: k for k, v in RANGES.items()}
RATIO_NONE = 0
THRESHOLD_RISING = 2
THRESHOLD_FALLING = 3
MAX_ADC = 32512

INFO = {"variant": 3, "serial": 4, "driver": 0, "usb": 1, "hw": 2}


class PicoError(RuntimeError):
    pass


def _ck(status: int, what: str) -> None:
    if status != PICO_OK:
        raise PicoError(f"{what} failed: PICO status 0x{status:X}")


class PS3000A:
    def __init__(self) -> None:
        self.h = C.c_int16()
        st = LIB.ps3000aOpenUnit(C.byref(self.h), None)
        if st in (PICO_POWER_SUPPLY_NOT_CONNECTED, PICO_USB3_0_DEVICE_NON_USB3_0_PORT):
            # 4-channel D models: run from USB power (no PSU / USB 2 port)
            st = LIB.ps3000aChangePowerSource(self.h, C.c_uint32(st))
        _ck(st, "ps3000aOpenUnit")
        self.ranges: dict[str, float] = {}

    def close(self) -> None:
        LIB.ps3000aStop(self.h)
        LIB.ps3000aCloseUnit(self.h)

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()

    def info(self, key: str) -> str:
        buf = C.create_string_buffer(64)
        n = C.c_int16()
        _ck(
            LIB.ps3000aGetUnitInfo(self.h, buf, C.c_int16(64), C.byref(n), C.c_uint32(INFO[key])),
            "GetUnitInfo",
        )
        return buf.value.decode()

    def channel(
        self, ch: str, enabled: bool = True, range_v: float = 5, offset_v: float = 0.0
    ) -> None:
        _ck(
            LIB.ps3000aSetChannel(
                self.h,
                C.c_int32(CH[ch]),
                C.c_int16(int(enabled)),
                C.c_int32(COUPLING_DC),
                C.c_int32(RANGES[range_v]),
                C.c_float(offset_v),
            ),
            f"SetChannel {ch}",
        )
        if enabled:
            self.ranges[ch] = range_v
        else:
            self.ranges.pop(ch, None)

    def digital_port(self, port: int, enabled: bool, level_v: float = 1.5) -> None:
        lvl = int(level_v / 5.0 * MAX_ADC)
        _ck(
            LIB.ps3000aSetDigitalPort(
                self.h, C.c_int32(port), C.c_int16(int(enabled)), C.c_int16(lvl)
            ),
            "SetDigitalPort",
        )

    def timebase(self, n_samples: int, want_dt_s: float) -> tuple[int, float]:
        """Smallest timebase whose interval is >= want_dt_s and is accepted."""
        # 3000D: n = 0..2 -> 2^n ns, n >= 3 -> (n - 2) * 8 ns
        dt_ns = C.c_float()
        maxs = C.c_int32()
        if want_dt_s <= 4e-9:
            cands = [0, 1, 2]
        else:
            n = max(3, round(want_dt_s / 8e-9) + 2)
            cands = [n, n + 1, n + 2]
        for tb in cands:
            st = LIB.ps3000aGetTimebase2(
                self.h,
                C.c_uint32(tb),
                C.c_int32(n_samples),
                C.byref(dt_ns),
                C.c_int16(0),
                C.byref(maxs),
                C.c_uint32(0),
            )
            if st == PICO_OK and dt_ns.value * 1e-9 >= want_dt_s * 0.99:
                return tb, dt_ns.value * 1e-9
        raise PicoError(
            f"no timebase for {want_dt_s} s / {n_samples} samples (last status 0x{st:X})"
        )

    def trigger_analog(
        self, ch: str, level_v: float, rising: bool = True, delay: int = 0, auto_ms: int = 0
    ) -> None:
        adc = int(level_v / self.ranges[ch] * MAX_ADC)
        _ck(
            LIB.ps3000aSetSimpleTrigger(
                self.h,
                C.c_int16(1),
                C.c_int32(CH[ch]),
                C.c_int16(adc),
                C.c_int32(THRESHOLD_RISING if rising else THRESHOLD_FALLING),
                C.c_uint32(delay),
                C.c_int16(auto_ms),
            ),
            "SetSimpleTrigger",
        )

    def no_trigger(self) -> None:
        _ck(
            LIB.ps3000aSetSimpleTrigger(
                self.h,
                C.c_int16(0),
                C.c_int32(0),
                C.c_int16(0),
                C.c_int32(2),
                C.c_uint32(0),
                C.c_int16(0),
            ),
            "SetSimpleTrigger off",
        )

    def run_block(self, pre: int, post: int, timebase: int) -> None:
        self._n = pre + post
        t = C.c_int32()
        _ck(
            LIB.ps3000aRunBlock(
                self.h,
                C.c_int32(pre),
                C.c_int32(post),
                C.c_uint32(timebase),
                C.c_int16(0),
                C.byref(t),
                C.c_uint32(0),
                None,
                None,
            ),
            "RunBlock",
        )

    def ready(self) -> bool:
        r = C.c_int16()
        _ck(LIB.ps3000aIsReady(self.h, C.byref(r)), "IsReady")
        return bool(r.value)

    def wait(self, timeout_s: float) -> bool:
        t_end = time.monotonic() + timeout_s
        while time.monotonic() < t_end:
            if self.ready():
                return True
            time.sleep(0.01)
        LIB.ps3000aStop(self.h)
        return False

    def read(self, analog: list[str], digital_ports: list[int] = ()) -> dict[str, np.ndarray]:
        bufs = {}
        for ch in analog:
            b = np.zeros(self._n, dtype=np.int16)
            _ck(
                LIB.ps3000aSetDataBuffer(
                    self.h,
                    C.c_int32(CH[ch]),
                    b.ctypes.data_as(C.POINTER(C.c_int16)),
                    C.c_int32(self._n),
                    C.c_uint32(0),
                    C.c_int32(RATIO_NONE),
                ),
                f"SetDataBuffer {ch}",
            )
            bufs[ch] = b
        for p in digital_ports:
            b = np.zeros(self._n, dtype=np.int16)
            _ck(
                LIB.ps3000aSetDataBuffer(
                    self.h,
                    C.c_int32(p),
                    b.ctypes.data_as(C.POINTER(C.c_int16)),
                    C.c_int32(self._n),
                    C.c_uint32(0),
                    C.c_int32(RATIO_NONE),
                ),
                f"SetDataBuffer port {p:X}",
            )
            bufs[f"port{p & 1}"] = b
        n = C.c_uint32(self._n)
        ov = C.c_int16()
        _ck(
            LIB.ps3000aGetValues(
                self.h,
                C.c_uint32(0),
                C.byref(n),
                C.c_uint32(1),
                C.c_int32(RATIO_NONE),
                C.c_uint32(0),
                C.byref(ov),
            ),
            "GetValues",
        )
        out = {}
        for k, b in bufs.items():
            b = b[: n.value]
            out[k] = (
                b.astype(np.float64) / MAX_ADC * self.ranges[k]
                if k in self.ranges
                else b.astype(np.uint16)
            )
        return out


# --- built-in signal generator (AWG BNC) ---------------------------------
WAVE = {"sine": 0, "square": 1, "triangle": 2, "dc": 8}


def _siggen(
    self, wave: str, freq_hz: float = 0.0, pk_to_pk_v: float = 0.0, offset_v: float = 0.0
) -> None:
    _ck(
        LIB.ps3000aSetSigGenBuiltInV2(
            self.h,
            C.c_int32(int(offset_v * 1e6)),
            C.c_uint32(int(pk_to_pk_v * 1e6)),
            C.c_int32(WAVE[wave]),
            C.c_double(freq_hz),
            C.c_double(freq_hz),
            C.c_double(0.0),
            C.c_double(0.0),
            C.c_int32(0),
            C.c_int32(0),
            C.c_uint32(0),
            C.c_uint32(0),
            C.c_int32(0),
            C.c_int32(0),
            C.c_int16(0),
        ),
        f"SetSigGenBuiltInV2 {wave}",
    )


PS3000A.siggen = _siggen
