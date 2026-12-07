"""Valve-output edge timing with the PicoScope 3405D MSO on the ROCK (TODO.md §3).

Wiring (valve power OFF, scope ground clip on T7 GND):
  analog A  -> FIO0 (valve.v07)     trigger: rising edge on A = t 0
  analog B  -> DAC0 (valve.v06)     optional, second probe (0/5 V, 10 V range)
  digital D0..D3 (optional, MSO pod, threshold 1.5 V):
      D0 -> FIO0 (v07)  D1 -> EIO3 (v04)  D2 -> CIO0 (v13)  D3 -> DAC0 (v06)

Default mode fires `bench_check` through the node API (control mode on,
LOAD, ARM, FIRE, then RESET and control mode off) and compares every edge
with the sequence table. `--listen S` only arms the scope and waits up to
S seconds for an edge on A (no node calls), e.g. for power-cycle glitches.
"""

from __future__ import annotations

import argparse
import csv
import json
import time
import urllib.error
import urllib.request
from pathlib import Path

import numpy as np
from ps3000a import DIGITAL_PORT0, PS3000A

API = "http://127.0.0.1:8000/api"
SEQ = "bench_check"
# expected (rise, fall) per valve in s after the v07 rising edge
EXPECTED = {"v07": (0.0, 0.4), "v04": (0.4, 0.8), "v13": (0.8, 1.2), "v06": (1.2, 1.6)}
DIGITAL = {0: "v07", 1: "v04", 2: "v13", 3: "v06"}
OUT = Path("/data/tbctl/pico/runs")


def api(method: str, path: str, body: dict | None = None) -> dict:
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(
        API + path, data=data, method=method, headers={"Content-Type": "application/json"}
    )
    try:
        return json.load(urllib.request.urlopen(req, timeout=15))
    except urllib.error.HTTPError as e:
        raise SystemExit(f"API {method} {path} -> {e.code}: {e.read().decode()[:300]}") from e


def seq_state() -> str:
    return api("GET", "/status")["sequencer"]["state"]


def wait_state(want: set[str], timeout_s: float) -> str:
    t_end = time.monotonic() + timeout_s
    while time.monotonic() < t_end:
        s = seq_state()
        if s in want:
            return s
        time.sleep(0.05)
    raise SystemExit(f"sequencer did not reach {want} (is {seq_state()})")


def edges(t: np.ndarray, high: np.ndarray) -> list[tuple[float, str]]:
    d = np.diff(high.astype(np.int8))
    idx = np.nonzero(d)[0]
    return [(float(t[i + 1]), "rise" if d[i] > 0 else "fall") for i in idx]


def compare(name: str, ed: list[tuple[float, str]]) -> list[dict]:
    rows = []
    exp = EXPECTED[name]
    rises = [x for x, k in ed if k == "rise"]
    falls = [x for x, k in ed if k == "fall"]
    for kind, got, want in (("rise", rises, exp[0]), ("fall", falls, exp[1])):
        if not got:
            rows.append(
                {
                    "valve": name,
                    "edge": kind,
                    "expected_s": want,
                    "measured_s": None,
                    "error_ms": None,
                }
            )
            continue
        best = min(got, key=lambda x: abs(x - want))
        rows.append(
            {
                "valve": name,
                "edge": kind,
                "expected_s": want,
                "measured_s": round(best, 6),
                "error_ms": round((best - want) * 1e3, 3),
            }
        )
    extra = len(ed) - 2
    if extra > 0:
        rows.append(
            {
                "valve": name,
                "edge": f"{extra} extra edge(s)",
                "expected_s": None,
                "measured_s": [round(x, 6) for x, _ in ed],
                "error_ms": None,
            }
        )
    return rows


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument(
        "--listen", type=float, default=0.0, help="only wait S s for an edge on A, no node calls"
    )
    ap.add_argument("--dt", type=float, default=10e-6, help="sample interval (s)")
    ap.add_argument("--post", type=float, default=2.0, help="capture after trigger (s)")
    ap.add_argument("--pre", type=float, default=0.1, help="capture before trigger (s)")
    ap.add_argument("--level", type=float, default=1.5, help="threshold (V)")
    args = ap.parse_args()

    OUT.mkdir(parents=True, exist_ok=True)
    stamp = time.strftime("%Y%m%d-%H%M%S")
    with PS3000A() as s:
        s.channel("A", True, range_v=5)
        s.channel("B", True, range_v=10)
        for ch in "CD":
            s.channel(ch, False)
        s.digital_port(DIGITAL_PORT0, True, level_v=args.level)
        s.digital_port(0x81, False)
        pre, post = int(args.pre / args.dt), int(args.post / args.dt)
        tb, dt = s.timebase(pre + post, args.dt)
        s.trigger_analog("A", args.level, rising=True)
        print(
            f"scope {s.info('variant')} {s.info('serial')}: dt {dt * 1e6:.2f} us, {pre + post} samples"
        )

        if not args.listen:
            st = api("GET", "/status")
            if st["sequencer"]["state"] != "IDLE" or st["recording"]["active"]:
                raise SystemExit(
                    f"node not idle: {st['sequencer']['state']}, recording {st['recording']['active']}"
                )
            api("POST", "/control-mode", {"enabled": True})
        try:
            if not args.listen:
                api("POST", f"/sequences/{SEQ}/load")
                wait_state({"LOADED"}, 10)
                api("POST", "/sequences/arm", {"confirm": SEQ})
                wait_state({"ARMED"}, 5)
            s.run_block(pre, post, tb)
            time.sleep(0.2)  # scope armed before the edge
            if not args.listen:
                api("POST", "/sequences/fire", {"confirm": SEQ})
                final = wait_state({"DONE", "ABORTED", "FAULT"}, 10)
                print(f"sequencer: {final}")
            ok = s.wait(args.listen or (args.post + 5))
        finally:
            if not args.listen:
                with __import__("contextlib").suppress(SystemExit):
                    if seq_state() in {"LOADED", "DONE", "ABORTED", "FAULT"}:
                        api("POST", "/sequences/reset")
                api("POST", "/control-mode", {"enabled": False})
        if not ok:
            raise SystemExit("no trigger on A (FIO0 / v07): check probe and ground")
        data = s.read(["A", "B"], [DIGITAL_PORT0])

    a = data["A"]
    port = data["port0"]
    t = (np.arange(len(a)) - pre) * dt
    np.savez_compressed(
        OUT / f"{stamp}.npz",
        t=t.astype(np.float32),
        A=a.astype(np.float32),
        B=data["B"].astype(np.float32),
        port0=port,
    )

    rows: list[dict] = []
    ea = edges(t, a > args.level)
    print(f"\nA (FIO0/v07): {len(ea)} edges, high {a.max():.2f} V, low {a.min():.2f} V")
    if not args.listen:
        rows += compare("v07", ea)
    else:
        for x, k in ea:
            print(f"  {k} at {x * 1e3:+.3f} ms")
    b = data["B"]
    eb = edges(t, b > args.level)
    if eb:
        print(f"B (DAC0/v06): {len(eb)} edges, high {b.max():.2f} V")
        if args.listen:
            for x, k in eb:
                print(f"  {k} at {x * 1e3:+.3f} ms")
        else:
            rows += [dict(r, valve=f"{r['valve']} (B)") for r in compare("v06", eb)]
    for bit, name in DIGITAL.items():
        ed = edges(t, (port >> bit) & 1)
        if not ed:
            continue
        print(f"D{bit} ({name}): {len(ed)} edges")
        if args.listen:
            for x, k in ed:
                print(f"  {k} at {x * 1e3:+.3f} ms")
        else:
            rows += [dict(r, valve=f"{r['valve']} (D{bit})") for r in compare(name, ed)]

    if rows:
        print(f"\n{'valve':12s} {'edge':8s} {'expected':>9s} {'measured':>11s} {'error':>9s}")
        for r in rows:
            if r["expected_s"] is None:
                print(f"{r['valve']:12s} {r['edge']}: {r['measured_s']}")
                continue
            m = "-" if r["measured_s"] is None else f"{r['measured_s']:.6f}"
            e = "MISSING" if r["error_ms"] is None else f"{r['error_ms']:+.3f} ms"
            print(f"{r['valve']:12s} {r['edge']:8s} {r['expected_s']:9.3f} {m:>11s} {e:>9s}")
        with open(OUT / f"{stamp}_edges.csv", "w", newline="") as f:
            w = csv.DictWriter(
                f, fieldnames=["valve", "edge", "expected_s", "measured_s", "error_ms"]
            )
            w.writeheader()
            w.writerows(rows)
        errs = [abs(r["error_ms"]) for r in rows if r["error_ms"] is not None]
        if errs:
            print(f"\nmax |error| {max(errs):.3f} ms over {len(errs)} edges")
    print(f"saved {OUT / stamp}*")


if __name__ == "__main__":
    main()
