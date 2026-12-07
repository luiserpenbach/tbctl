"""Sine from the PicoScope AWG into AIN60 (sen_a.v01, CB37 "AIN12" on X3),
recorded by a temporary tbctl-node at RATE Hz (service must be stopped).

The temp node uses a copy of configs-hopper with only rate_groups.default
changed, listens on 127.0.0.1:8100 and records to /data/tbctl/sinetest.
No control mode, valves or sequences. Prints fitted frequency / amplitude /
offset / residual per test frequency against the AWG setting.
"""

from __future__ import annotations

import json
import shutil
import signal
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

import h5py
import numpy as np
import yaml
from ps3000a import PS3000A

RATE = float(sys.argv[1]) if len(sys.argv) > 1 else 2000.0
FREQS = [1.0, 10.0, 50.0, 100.0, 250.0, 500.0, 900.0]
PP = 2.0  # V peak-to-peak -> 1.0 V amplitude
DUR = 4.0
SETTLE = 0.5
BASE = "/data/tbctl/sinetest"
SRC = "/opt/tbctl/configs-hopper"
NODE = "/opt/tbctl/.venv/bin/tbctl-node"
PORT = 8100
URL = f"http://127.0.0.1:{PORT}/api"
TAG = "sen_a.v01"


def get(p):
    return json.load(urllib.request.urlopen(URL + p, timeout=5))


def post(p, body):
    req = urllib.request.Request(
        URL + p, data=json.dumps(body).encode(), headers={"Content-Type": "application/json"}
    )
    return json.load(urllib.request.urlopen(req, timeout=15))


def fit(t, y, f0):
    """FFT peak near f0 (zero-padded), then least squares sin/cos/offset."""
    y0 = y - y.mean()
    n = len(y0)
    dt = float(np.median(np.diff(t)))
    pad = 32 * n
    spec = np.abs(np.fft.rfft(y0 * np.hanning(n), pad))
    fr = np.fft.rfftfreq(pad, dt)
    band = (fr > 0.7 * f0) & (fr < 1.3 * f0)
    f = float(fr[band][np.argmax(spec[band])])
    # refine f by a small grid search on the least-squares residual
    best = None
    for ff in np.linspace(f - 2 / (n * dt), f + 2 / (n * dt), 81):
        m = np.column_stack(
            [np.sin(2 * np.pi * ff * t), np.cos(2 * np.pi * ff * t), np.ones_like(t)]
        )
        c, res, *_ = np.linalg.lstsq(m, y, rcond=None)
        r = float(res[0]) if len(res) else float(np.sum((y - m @ c) ** 2))
        if best is None or r < best[0]:
            best = (r, ff, c)
    r, f, c = best
    amp = float(np.hypot(c[0], c[1]))
    resid = np.sqrt(r / n)
    return f, amp, float(c[2]), resid


def main():
    shutil.rmtree(BASE, ignore_errors=True)
    cfg = f"{BASE}/cfg"
    shutil.copytree(SRC, cfg, ignore=shutil.ignore_patterns(".backups"))
    ch_path = Path(cfg) / "channels.yaml"
    data = yaml.safe_load(ch_path.read_text())
    data["rate_groups"]["default"]["rate_hz"] = RATE
    ch_path.write_text(yaml.safe_dump(data, sort_keys=False))

    logf = open(f"{BASE}/node.log", "w")  # noqa: SIM115 - outlives this block (node stdout)
    node = subprocess.Popen(
        [
            NODE,
            "--config-dir",
            cfg,
            "--data-dir",
            f"{BASE}/runs",
            "--log-dir",
            f"{BASE}/logs",
            "--host",
            "127.0.0.1",
            "--port",
            str(PORT),
        ],
        stdout=logf,
        stderr=subprocess.STDOUT,
        cwd="/opt/tbctl",
    )
    log = []
    try:
        t_end = time.time() + 40
        while time.time() < t_end:
            if node.poll() is not None:
                raise SystemExit("temp node exited, see node.log")
            try:
                st = get("/status")
                if st["acquisition"]["running"]:
                    break
            except Exception:
                pass
            time.sleep(0.5)
        else:
            raise SystemExit("temp node did not start")
        if st["sequencer"]["state"] != "IDLE":
            raise SystemExit(f"sequencer {st['sequencer']['state']}: stopping")
        print(f"temp node up, stream {st['acquisition']['scan_rate_hz']:g} Hz", flush=True)
        with PS3000A() as s:
            s.siggen("dc", offset_v=0.0)
            time.sleep(1.0)
            post("/runs/start", {"name": f"sine_{int(RATE)}hz", "operator": "sinetest"})
            try:
                for f in FREQS:
                    s.siggen("sine", freq_hz=f, pk_to_pk_v=PP)
                    t0 = time.time()
                    time.sleep(DUR)
                    log.append((f, t0, time.time()))
                    print(f"  {f:g} Hz done", flush=True)
            finally:
                s.siggen("dc", offset_v=0.0)
                stopped = post("/runs/stop", {})
        acq = get("/status")["acquisition"]
    finally:
        if node.poll() is None:
            node.send_signal(signal.SIGTERM)
            try:
                node.wait(20)
            except subprocess.TimeoutExpired:
                node.kill()
        logf.close()
    text = Path(f"{BASE}/node.log").read_text()
    print(
        f"node log: backlog {text.count('stream backlog')}, read failed {text.count('stream read failed')}, "
        f"errors {text.count(' ERROR ')}; stream_ok at end {acq['stream_ok']}"
    )

    with h5py.File(stopped["path"], "r") as h:
        g = h["groups/default"]
        tags = [x.decode() if isinstance(x, bytes) else str(x) for x in g.attrs["tags"]]
        t = g["t"][:]
        y = g["data"][:, tags.index(TAG)]
    dt = np.diff(t)
    print(
        f"\nrecorded {len(t)} samples, dt {dt.mean() * 1e6:.2f} us (min {dt.min() * 1e6:.2f}, "
        f"max {dt.max() * 1e6:.2f}) -> {1 / dt.mean():.2f} Hz\n"
    )
    print(
        f"{'AWG Hz':>8s} {'meas Hz':>10s} {'f err':>9s} {'amp V':>8s} {'amp err':>8s} {'offset mV':>9s} "
        f"{'resid mV':>8s} {'samples/period':>14s}"
    )
    rows = []
    for f, t0, t1 in log:
        m = (t >= t0 + SETTLE) & (t <= t1 - 0.1)
        tt, yy = t[m] - t[m][0], y[m]
        fm, amp, off, resid = fit(tt, yy, f)
        rows.append(
            {"f_set": f, "f_meas": fm, "amp": amp, "offset": off, "resid": resid, "n": int(m.sum())}
        )
        print(
            f"{f:8g} {fm:10.4f} {1e6 * (fm - f) / f:+7.0f}ppm {amp:8.4f} {100 * (amp - PP / 2) / (PP / 2):+7.2f}% "
            f"{off * 1e3:+9.2f} {resid * 1e3:8.2f} {RATE / f:14.1f}"
        )
    Path(f"{BASE}/results.json").write_text(json.dumps(rows, indent=1))


if __name__ == "__main__":
    main()
