"""Feed known signals from the PicoScope AWG into a Mux80 input and compare
with what tbctl records (run on the ROCK, node running, IDLE).

Wiring (CB37 on Mux80 X3):
  AWG tip  -> "AIN12" = AIN60 = sen_a.v01      AWG ground -> GND
  scope A  -> "AIN12" (reference)               A ground   -> GND
  wire "AIN10" (= AIN58 = sen_a.v02) -> GND     (crosstalk victim)

Node calls: recording start/stop only (no control mode, valves or sequences).
`--no-record` only drives the AWG and measures it on A.
"""

from __future__ import annotations

import argparse
import json
import time
import urllib.error
import urllib.request

import h5py
import numpy as np
from ps3000a import DIGITAL_PORT0, PS3000A

API = "http://127.0.0.1:8000/api"
SIG, VICTIM = "sen_a.v01", "sen_a.v02"
SETTLE_S = 0.6  # skip the start of each phase

PHASES = (
    [("dc", 0.0, 0.0, v, 3.0) for v in (-1.5, -0.75, 0.0, 0.75, 1.5)]
    + [("sine", f, 2.0, 0.0, 6.0) for f in (1.0, 10.0, 40.0)]
    + [("square", 5.0, 3.0, 0.0, 6.0)]
)


def api(method, path, body=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(
        API + path, data=data, method=method, headers={"Content-Type": "application/json"}
    )
    try:
        return json.load(urllib.request.urlopen(req, timeout=15))
    except urllib.error.HTTPError as e:
        raise SystemExit(f"API {method} {path} -> {e.code}: {e.read().decode()[:300]}") from e


def scope_ref(s: PS3000A, dur_s: float, dt: float = 20e-6) -> np.ndarray:
    n = int(dur_s / dt)
    tb, _ = s.timebase(n, dt)
    s.run_block(0, n, tb)
    if not s.wait(dur_s + 3):
        raise SystemExit("scope capture timed out")
    return s.read(["A"])["A"]


def sine_fit(t: np.ndarray, y: np.ndarray, f0: float) -> tuple[float, float, float]:
    """Refine frequency around f0 by FFT peak, then least-squares amplitude/offset."""
    y0 = y - y.mean()
    n = len(y0)
    dt = float(np.median(np.diff(t)))
    pad = 16 * n
    spec = np.abs(np.fft.rfft(y0 * np.hanning(n), pad))
    freqs = np.fft.rfftfreq(pad, dt)
    band = (freqs > 0.5 * f0) & (freqs < 1.5 * f0)
    f = float(freqs[band][np.argmax(spec[band])])
    m = np.column_stack([np.sin(2 * np.pi * f * t), np.cos(2 * np.pi * f * t), np.ones_like(t)])
    c, *_ = np.linalg.lstsq(m, y, rcond=None)
    return f, float(np.hypot(c[0], c[1])), float(c[2])


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--no-record", action="store_true")
    args = ap.parse_args()

    log = []
    with PS3000A() as s:
        s.channel("A", True, range_v=5)
        for ch in "BCD":
            s.channel(ch, False)
        s.digital_port(DIGITAL_PORT0, False)
        s.digital_port(0x81, False)
        s.no_trigger()
        s.siggen("dc", offset_v=0.0)
        time.sleep(0.5)

        run = None
        if not args.no_record:
            st = api("GET", "/status")
            if st["recording"]["active"] or st["sequencer"]["state"] not in ("IDLE",):
                raise SystemExit(
                    f"node busy: {st['sequencer']['state']}, recording {st['recording']['active']}"
                )
            run = api(
                "POST",
                "/runs/start",
                {
                    "name": "siggen_test",
                    "operator": "siggen",
                    "notes": "PicoScope AWG -> AIN60 (sen_a.v01), AIN58 grounded",
                },
            )
            print(f"recording {run['run_id']}")
        try:
            for wave, f, pp, off, dur in PHASES:
                s.siggen(wave, freq_hz=f, pk_to_pk_v=pp, offset_v=off)
                t0 = time.time()
                time.sleep(SETTLE_S)
                ref = scope_ref(s, min(1.0, dur - SETTLE_S - 0.4))
                rem = dur - (time.time() - t0)
                if rem > 0:
                    time.sleep(rem)
                t1 = time.time()
                entry = {
                    "wave": wave,
                    "f": f,
                    "pp": pp,
                    "off": off,
                    "t0": t0,
                    "t1": t1,
                    "ref_mean": float(ref.mean()),
                    "ref_pp": float(np.percentile(ref, 99.5) - np.percentile(ref, 0.5)),
                }
                if wave == "sine":
                    tt = np.arange(len(ref)) * 20e-6
                    entry["ref_f"], entry["ref_amp"], _ = sine_fit(tt, ref, f)
                log.append(entry)
                print(
                    f"{wave:6s} f={f:5.1f} pp={pp} off={off:+.2f}: scope mean {entry['ref_mean']:+.3f} V, "
                    f"pp {entry['ref_pp']:.3f} V",
                    flush=True,
                )
        finally:
            s.siggen("dc", offset_v=0.0)
            if run:
                stopped = api("POST", "/runs/stop", {})
                print(f"stopped {stopped['run_id']}")

    if not run:
        return
    path = stopped["path"]
    with h5py.File(path, "r") as f:
        g = f["groups/default"]
        tags = [x.decode() if isinstance(x, bytes) else str(x) for x in g.attrs["tags"]]
        t = g["t"][:]
        d = g["data"][:]
        rate = float(g.attrs["rate_hz"])
    sig, vic = d[:, tags.index(SIG)], d[:, tags.index(VICTIM)]
    print(f"\nrecording: {len(t)} samples at {rate:g} Hz, {path}\n")
    dc_rows = []
    for e in log:
        m = (t >= e["t0"] + SETTLE_S) & (t <= e["t1"] - 0.1)
        if m.sum() < 10:
            print(f"{e['wave']} {e['f']}: too few samples ({m.sum()})")
            continue
        ts, ys, yv = t[m], sig[m], vic[m]
        if e["wave"] == "dc":
            dc_rows.append((e["ref_mean"], float(ys.mean())))
            print(
                f"DC  set {e['off']:+.2f} V  scope {e['ref_mean']:+.4f} V  tbctl {ys.mean():+.4f} V "
                f"(noise {ys.std() * 1e3:.2f} mV rms)  diff {(ys.mean() - e['ref_mean']) * 1e3:+.1f} mV   "
                f"victim {yv.mean() * 1e3:+.2f} mV"
            )
        elif e["wave"] == "sine":
            fr, amp, off = sine_fit(ts - ts[0], ys, e["f"])
            print(
                f"SIN {e['f']:5.1f} Hz  scope {e['ref_f']:.3f} Hz / {e['ref_amp']:.4f} V  "
                f"tbctl {fr:.3f} Hz / {amp:.4f} V  amp ratio {amp / e['ref_amp']:.4f}  "
                f"victim pp {np.ptp(yv) * 1e3:.1f} mV"
            )
        else:
            hi = ys > ys.mean()
            step_sig = ys[hi].mean() - ys[~hi].mean()
            step_vic = yv[hi].mean() - yv[~hi].mean()
            # samples taken during a transition sit between the two levels
            mid = np.abs(ys - ys.mean()) < 0.25 * abs(step_sig)
            print(
                f"SQR {e['f']:.1f} Hz  step tbctl {step_sig:.4f} V (scope pp {e['ref_pp']:.3f} V)  "
                f"victim step {step_vic * 1e3:+.3f} mV = {100 * step_vic / step_sig:+.3f} % crosstalk  "
                f"({int(mid.sum())} transition samples)"
            )
    if len(dc_rows) >= 2:
        x, y = np.array(dc_rows).T
        gain, off = np.polyfit(x, y, 1)
        print(
            f"\nDC fit tbctl = {gain:.5f} * scope {off * 1e3:+.2f} mV  "
            f"(max residual {np.max(np.abs(y - (gain * x + off))) * 1e3:.2f} mV)"
        )
        print(
            "note: scope is 8-bit (~40 mV steps on the 5 V range), so it is the coarser reference for DC"
        )


if __name__ == "__main__":
    main()
