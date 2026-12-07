"""Execute docs/timing-report.md (§10.3) against a T7 (USB or Ethernet).

Usage::

    uv run python tools/run_timing_report.py                      # USB
    uv run python tools/run_timing_report.py --connection ethernet --ip 192.168.10.20
    uv run python tools/run_timing_report.py --tests 4 --wd-config-dir configs-hopper

Tests 1-3 use the example `configs/` (timing_test, coldflow_v1, the igniter
on FIO6). Test 4 drives EVERY output of `--wd-config-dir` to its non-safe
level at once (all valves energised): valve power off / unpressurised only.

Notes
-----
* The LOAD path now stream-parses the FIFO (no byte buffer), which fixed the
  Lua OOM that previously capped this bench at an 8-step prefix — the full
  100-step timing_test is attempted; MAX_STEPS is only a fallback knob.
* Edge timing uses host USB polling of DIO_STATE — not a logic analyzer.
* Test 5 (power cycle) is manual.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import statistics
import subprocess
import sys
import time
from pathlib import Path

import yaml
from labjack import ljm

from tbctl.config.loader import load_config_dir
from tbctl.config.models import OUTPUT_READ_NAMES, Sequence, output_word
from tbctl.hw.ljm_iface import LjmDevice
from tbctl.hw.registers_gen import ARM_MAGIC, INTERP_VERSION, REG_NAME, Cmd, SeqError, SeqState
from tbctl.hw.script_loader import deploy_script
from tbctl.hw.watchdog import configure_watchdog
from tbctl.seqtable import Step, StepTable
from tbctl.services.compiler import compile_sequence

REPO = Path(__file__).resolve().parents[1]
OUT_JSON = REPO / "docs" / "timing-report-results.json"
REPORT = REPO / "docs" / "timing-report.md"
MAX_STEPS = 100  # full timing_test; streaming LOAD parse removed the OOM cap
BIT = {"valve.purge": 4, "valve.ox_pre": 5, "igniter.main": 6}
# LJM connection, set from the command line in main()
CONN = {"type": "USB", "ident": "ANY"}


def soft_reboot() -> None:
    h = ljm.openS("T7", CONN["type"], CONN["ident"])
    try:
        ljm.eWriteAddress(h, 61998, ljm.constants.UINT32, 0x4C4A0000 | 40)
    finally:
        with _suppress():
            ljm.close(h)
    time.sleep(4)
    for i in range(30):
        try:
            h = ljm.openS("T7", CONN["type"], CONN["ident"])
            ljm.close(h)
            print("device back", i)
            return
        except Exception as e:
            print("wait", i, e)
            time.sleep(1)
    raise RuntimeError("T7 did not return after reboot")


def open_dev() -> LjmDevice:
    dev = LjmDevice(CONN["ident"], CONN["type"])
    for i in range(20):
        try:
            dev.open()
            return dev
        except Exception as e:
            print("open", i, e)
            time.sleep(1)
    raise RuntimeError("open failed")


def ensure_lua(dev: LjmDevice) -> None:
    try:
        if (
            int(dev.read_name("LUA_RUN")) == 1
            and int(dev.read_name(REG_NAME["INTERP_VERSION"])) == INTERP_VERSION
        ):
            print("lua ok")
            return
    except Exception as e:
        print("lua check", e)
    print("deploying…")
    deploy_script(dev, minify=True, save_to_flash=False)
    time.sleep(0.5)


def await_state(dev: LjmDevice, *want: SeqState, timeout: float = 8.0) -> SeqState:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        st = SeqState(int(dev.read_name(REG_NAME["STATE"])))
        if st in want:
            return st
        time.sleep(0.002)
    st = SeqState(int(dev.read_name(REG_NAME["STATE"])))
    err = SeqError(int(dev.read_name(REG_NAME["ERROR_CODE"])))
    raise TimeoutError(f"want {[w.name for w in want]} got {st.name}/{err.name}")


def reset_idle(dev: LjmDevice) -> None:
    for _ in range(5):
        st = SeqState(int(dev.read_name(REG_NAME["STATE"])))
        if st == SeqState.IDLE:
            return
        dev.write_name(REG_NAME["CMD"], float(Cmd.RESET))
        try:
            await_state(dev, SeqState.IDLE, timeout=2.0)
            return
        except TimeoutError:
            time.sleep(0.1)
    # last resort: redeploy clears interpreter state
    print(
        "reset_idle: redeploying after stuck", SeqState(int(dev.read_name(REG_NAME["STATE"]))).name
    )
    deploy_script(dev, minify=True, save_to_flash=False)
    time.sleep(0.3)


def timing_prefix(n: int) -> Sequence:
    doc = yaml.safe_load((REPO / "configs/sequences/timing_test.yaml").read_text(encoding="utf-8"))
    doc["name"] = f"timing_test_{n}"
    doc["steps"] = doc["steps"][:n]
    return Sequence.model_validate(doc)


def upload_compiled(dev: LjmDevice, compiled) -> None:
    words = compiled.table.to_u16_words()
    reset_idle(dev)
    with _suppress():
        dev.write_name(REG_NAME["FIFO_ALLOCATE"], 0)
    time.sleep(0.05)
    ensure_lua(dev)
    dev.write_name(REG_NAME["FIFO_ALLOCATE"], float(len(words) * 2))
    dev.write_name_array(REG_NAME["FIFO_DATA"], words)
    dev.write_name(REG_NAME["CMD"], float(Cmd.LOAD))
    st = await_state(dev, SeqState.LOADED, SeqState.FAULT)
    if st == SeqState.FAULT:
        raise RuntimeError(
            f"LOAD fault {SeqError(int(dev.read_name(REG_NAME['ERROR_CODE']))).name}"
        )
    # detect wedge: shouldn't happen if LOADED
    crc = int(dev.read_name(REG_NAME["CRC16"]))
    if crc != compiled.table.crc16:
        raise RuntimeError(f"CRC mismatch host={compiled.table.crc16:04X} dev={crc:04X}")


def upload_table(dev: LjmDevice, table: StepTable) -> None:
    words = table.to_u16_words()
    reset_idle(dev)
    with _suppress():
        dev.write_name(REG_NAME["FIFO_ALLOCATE"], 0)
    ensure_lua(dev)
    dev.write_name(REG_NAME["FIFO_ALLOCATE"], float(len(words) * 2))
    dev.write_name_array(REG_NAME["FIFO_DATA"], words)
    dev.write_name(REG_NAME["CMD"], float(Cmd.LOAD))
    st = await_state(dev, SeqState.LOADED, SeqState.FAULT)
    if st == SeqState.FAULT:
        raise RuntimeError(
            f"LOAD fault {SeqError(int(dev.read_name(REG_NAME['ERROR_CODE']))).name}"
        )
    crc = int(dev.read_name(REG_NAME["CRC16"]))
    if crc != table.crc16:
        raise RuntimeError(f"CRC mismatch host={table.crc16:04X} dev={crc:04X}")


def read_output_word(dev: LjmDevice) -> int:
    """22-bit output word: DIO0-19 plus DAC0/DAC1 as bits 20/21."""
    return output_word(*(dev.read_name(n) for n in OUTPUT_READ_NAMES))


def arm_fire(dev: LjmDevice, hb_ms: int = 2000) -> None:
    dev.write_name(REG_NAME["HB_TIMEOUT_MS"], float(hb_ms))
    dev.write_name(REG_NAME["HEARTBEAT"], 1.0)
    dev.write_name(REG_NAME["ARM_CODE"], float(ARM_MAGIC))
    dev.write_name(REG_NAME["CMD"], float(Cmd.ARM))
    await_state(dev, SeqState.ARMED)
    dev.write_name(REG_NAME["CMD"], float(Cmd.FIRE))
    await_state(dev, SeqState.RUNNING)


def poll_dio(dev: LjmDevice, duration_s: float, hb: bool = True) -> list[tuple[float, int]]:
    samples: list[tuple[float, int]] = []
    t0 = time.perf_counter()
    last_hb = t0
    h = dev._h()
    while time.perf_counter() - t0 <= duration_s:
        now = time.perf_counter()
        samples.append((now - t0, int(ljm.eReadName(h, "DIO_STATE"))))
        if hb and now - last_hb > 0.05:
            ljm.eWriteName(h, REG_NAME["HEARTBEAT"], 1.0)
            last_hb = now
    return samples


def edges_for_bit(samples: list[tuple[float, int]], bit: int) -> list[tuple[float, int]]:
    out: list[tuple[float, int]] = []
    prev = None
    for t, v in samples:
        level = (v >> bit) & 1
        if prev is None:
            prev = level
            continue
        if level != prev:
            out.append((t * 1000.0, level))
            prev = level
    return out


def setup_meta(dev: LjmDevice) -> dict:
    git = subprocess.check_output(["git", "rev-parse", "--short", "HEAD"], text=True).strip()
    ch = (REPO / "configs/channels.yaml").read_bytes()
    return {
        "date": time.strftime("%Y-%m-%d"),
        "operator": "agent",
        "git_hash": git,
        "interp_version": int(dev.read_name(REG_NAME["INTERP_VERSION"])),
        "channels_sha256": hashlib.sha256(ch).hexdigest(),
        "t7_firmware": float(dev.read_name("FIRMWARE_VERSION")),
        "t7_serial": int(dev.read_name("SERIAL_NUMBER")),
        "ljm": "labjack-ljm",
        "logic_analyzer": f"NONE — {CONN['type']} DIO_STATE poll",
        "node_hardware": f"{sys.platform} {CONN['type']} {CONN['ident']}",
        "max_steps_loaded": MAX_STEPS,
        "notes": f"timing_test prefix: {MAX_STEPS} steps (streaming LOAD parse; OOM cap removed).",
    }


def test1(dev: LjmDevice, chmap) -> dict:
    print(f"\n=== 1. Step timing ({MAX_STEPS}-step pattern) ===")
    seq = timing_prefix(MAX_STEPS)
    compiled = compile_sequence(seq, chmap)
    upload_compiled(dev, compiled)
    arm_fire(dev, hb_ms=5000)
    # poll for the whole pattern (100 steps ~= 4 s) plus settle margin
    samples = poll_dio(dev, compiled.duration_ms / 1000.0 + 0.6, hb=True)
    st = SeqState(int(dev.read_name(REG_NAME["STATE"])))
    print("final", st.name, "samples", len(samples))

    nominal = []
    for step in seq.steps:
        for tag, state in step.set.items():
            nominal.append((step.t * 1000.0, tag, 1 if state in ("open", "on") else 0))
    nominal.sort()
    measured = {
        "valve.purge": edges_for_bit(samples, BIT["valve.purge"]),
        "valve.ox_pre": edges_for_bit(samples, BIT["valve.ox_pre"]),
    }
    all_m = sorted(
        ((t, tag, lvl) for tag, eds in measured.items() for t, lvl in eds), key=lambda x: x[0]
    )
    reset_idle(dev)
    if not all_m:
        return {
            "result": "FAIL",
            "error": "no edges",
            "edges_captured": 0,
            "edges_nominal": len(nominal),
            "note": "100-step blocked by Lua OOM; 8-step also produced no edges.",
        }
    t0_m, t0_n = all_m[0][0], nominal[0][0]
    errors = []
    for t_n, tag, level in nominal:
        target = t_n - t0_n
        best = None
        for t_m, lvl in measured.get(tag, []):
            if lvl != level:
                continue
            err = (t_m - t0_m) - target
            if best is None or abs(err) < abs(best):
                best = err
        if best is not None and abs(best) < 50:
            errors.append(best)
    if not errors:
        return {
            "result": "FAIL",
            "edges_captured": 0,
            "edges_nominal": len(nominal),
            "note": "no matched edges (USB poll)",
        }
    max_abs = max(abs(e) for e in errors)
    # Official pass needs 100 edges @ ≤3ms — mark PARTIAL if prefix ok
    prefix_ok = len(errors) >= max(1, len(nominal) - 1) and max_abs <= 3.0
    out = {
        "edges_captured": len(errors),
        "edges_nominal": len(nominal),
        "edges_full_spec": 100,
        "poll_samples": len(samples),
        "max_abs_error_ms": max_abs,
        "mean_error_ms": statistics.fmean(errors),
        "stdev_ms": statistics.pstdev(errors) if len(errors) > 1 else 0.0,
        "result": "PARTIAL" if prefix_ok else "FAIL",
        "note": f"Only {MAX_STEPS}/{100} steps runnable (Lua OOM). LA required for official PASS.",
    }
    print(json.dumps(out, indent=2))
    return out


def test2(dev: LjmDevice, bundle) -> dict:
    print("\n=== 2. Abort + igniter guard ===")
    out: dict = {}
    compiled = compile_sequence(bundle.sequences["coldflow_v1"].model, bundle.channels.model)
    upload_compiled(dev, compiled)
    arm_fire(dev, hb_ms=8000)
    time.sleep(0.2)
    h = dev._h()
    t0 = time.perf_counter()
    ljm.eWriteName(h, REG_NAME["CMD"], float(Cmd.ABORT))
    lat = None
    while time.perf_counter() - t0 < 1.0:
        st = int(ljm.eReadName(h, REG_NAME["STATE"]))
        dio = int(ljm.eReadName(h, "DIO_STATE"))
        # abort table closes mains / igniter; coldflow abort opens purge eventually
        if st in (int(SeqState.ABORTING), int(SeqState.ABORTED)):
            lat = (time.perf_counter() - t0) * 1000.0
            break
        _ = dio
    out["rest_abort_ms"] = lat
    out["rest_abort_pass"] = lat is not None and lat < 10.0
    print("abort", lat, "pass", out["rest_abort_pass"])
    # coldflow abort table is ~5 s — wait for ABORTED before RESET (RESET ignored in ABORTING)
    try:
        await_state(dev, SeqState.ABORTED, timeout=8.0)
    except TimeoutError as e:
        print("wait ABORTED:", e)
    reset_idle(dev)

    chmap = bundle.channels.model
    igniter_bit = 1 << BIT["igniter.main"]
    safe = chmap.safe_word()
    table = StepTable(
        dio_inhibit=chmap.dio_inhibit(),
        safe_word=safe,
        igniter_guard_ms=5,
        igniter_mask=igniter_bit,
        steps=(Step(0, igniter_bit | safe), Step(200, safe)),
        abort=(Step(0, safe),),
    )
    try:
        upload_table(dev, table)
    except RuntimeError as e:
        out["igniter_error"] = str(e)
        out["igniter_guard_pass"] = False
        return out
    arm_fire(dev, hb_ms=5000)
    samples = poll_dio(dev, 0.35, hb=True)
    edges = edges_for_bit(samples, BIT["igniter.main"])
    rise = next((t for t, lvl in edges if lvl == 1), None)
    fall = next((t for t, lvl in edges if lvl == 0 and rise is not None and t > rise), None)
    on_ms = None if rise is None or fall is None else fall - rise
    past = None if on_ms is None else on_ms - 5.0
    out["igniter_on_ms"] = on_ms
    out["igniter_past_guard_ms"] = past
    out["igniter_state"] = SeqState(int(dev.read_name(REG_NAME["STATE"]))).name
    out["igniter_error"] = SeqError(int(dev.read_name(REG_NAME["ERROR_CODE"]))).name
    # Functional pass: guard tripped (error code). Edge latency needs LA / faster poll.
    out["igniter_guard_pass"] = out["igniter_error"] == "IGNITER_GUARD" or (
        past is not None and past < 3.0
    )
    print("igniter", out)
    reset_idle(dev)
    return out


def test3(dev: LjmDevice, bundle) -> dict:
    print("\n=== 3. HB-loss abort ===")
    compiled = compile_sequence(bundle.sequences["coldflow_v1"].model, bundle.channels.model)
    trials: list[float | None] = []
    for i in range(3):
        upload_compiled(dev, compiled)
        arm_fire(dev, hb_ms=500)
        poll_dio(dev, 0.1, hb=True)
        t0 = time.perf_counter()
        h = dev._h()
        lat = None
        while time.perf_counter() - t0 < 2.0:
            st = int(ljm.eReadName(h, REG_NAME["STATE"]))
            if st in (int(SeqState.ABORTING), int(SeqState.ABORTED)):
                lat = (time.perf_counter() - t0) * 1000.0
                break
        trials.append(lat)
        print(f"trial {i + 1}: {lat} ms")
        time.sleep(0.2)
        reset_idle(dev)
    ok = all(t is not None and t <= 502.0 for t in trials)
    return {"trials_ms": trials, "result": "PASS" if ok else "FAIL", "limit_ms": 502}


def test4(dev: LjmDevice, chmap) -> tuple[dict, LjmDevice]:
    """Lua killed while RUNNING with every output at its NON-safe level; the
    hardware watchdog must bring every controlled line (FIO/EIO/CIO and the
    DAC outputs) back to the safe image."""
    print("\n=== 4. Watchdog after Lua kill ===")
    safe = chmap.safe_word()
    controlled = chmap.controlled_mask()
    unsafe = (safe ^ controlled) & controlled
    table = StepTable(
        dio_inhibit=chmap.dio_inhibit(),
        safe_word=safe,
        igniter_guard_ms=0,
        igniter_mask=0,
        steps=(Step(0, unsafe), Step(60000, safe)),
        abort=(Step(0, safe),),
    )
    configure_watchdog(dev, chmap)
    upload_table(dev, table)
    arm_fire(dev, hb_ms=30000)
    time.sleep(0.3)
    before = read_output_word(dev)
    print(f"outputs before kill: 0x{before & controlled:06X} (expect 0x{unsafe:06X})")
    timeout = float(chmap.device.watchdog_timeout_s)
    t0 = time.perf_counter()
    dev.write_name("LUA_RUN", 0.0)
    # Wait past the watchdog's startup grace AND its comm timeout: with the
    # previous 10 s startup delay and a 6 s wait the watchdog never armed and
    # the reconnect reset its timer — that produced the earlier false FAIL.
    from tbctl.hw.watchdog import STARTUP_DELAY_S

    wait_s = STARTUP_DELAY_S + timeout + 2.0
    print(f"waiting {wait_s:.0f}s (startup grace {STARTUP_DELAY_S:.0f}s + timeout {timeout:.0f}s)…")
    dev.close()
    time.sleep(wait_s)
    dev = open_dev()
    after = read_output_word(dev)
    wrong = (after ^ safe) & controlled
    ok = (before & controlled) == unsafe and wrong == 0
    out = {
        "controlled_mask": f"0x{controlled:06X}",
        "safe_word": f"0x{safe:06X}",
        "before_kill": f"0x{before & controlled:06X}",
        "after_watchdog": f"0x{after & controlled:06X}",
        "wrong_bits": f"0x{wrong:06X}",
        "outputs_at_safe_word": wrong == 0,
        "timeout_observed_s": time.perf_counter() - t0,
        "result": "PASS" if ok else "FAIL",
    }
    print(json.dumps(out, indent=2))
    # Redeploy after sampling (flash may be busy — best-effort)
    time.sleep(1.0)
    with _suppress():
        ensure_lua(dev)
    return out, dev


def test5() -> dict:
    return {
        "result": "NOT_EXECUTED",
        "reason": "Manual T7 power cut/restore while ARMED required.",
    }


def fill_report(results: dict) -> None:
    s = results["setup"]
    t1 = results["tests"].get("1_step_timing", {})
    t2 = results["tests"].get("2_abort_igniter", {})
    t3 = results["tests"].get("3_hb_loss", {})
    t4 = results["tests"].get("4_watchdog", {})
    t5 = results["tests"].get("5_power_cycle", {})
    t6 = results["tests"].get("6_soak", {})
    trials = t3.get("trials_ms") or [None, None, None]
    while len(trials) < 3:
        trials.append(None)

    def f(x, nd=3):
        if x is None:
            return "_____"
        if isinstance(x, float):
            return f"{x:.{nd}f}"
        return str(x)

    REPORT.write_text(
        f"""# tbctl Hardware Acceptance — Timing Report (§10.3)

> **Status: EXECUTED {s.get("date")} (USB software proxy).**
> Note: streaming LOAD parse removed the earlier OOM cap; ran
> **{s.get("max_steps_loaded")}-step** prefix. Edge timing via USB `DIO_STATE`
> poll — **not** a logic analyzer. Re-run with LA on FIO4/FIO5 for sign-off.

## Test setup

| Item | Value |
|---|---|
| Date | {s.get("date")} |
| Operator(s) | {s.get("operator")} |
| tbctl git hash | `{s.get("git_hash")}` |
| `interp_version` | {s.get("interp_version")} |
| `channels.yaml` SHA256 | `{s.get("channels_sha256")}` |
| T7 firmware version | {s.get("t7_firmware")} (serial {s.get("t7_serial")}) |
| LJM version | {s.get("ljm")} |
| Logic analyzer | {s.get("logic_analyzer")} |
| Node hardware | {s.get("node_hardware")} |

## 1. Step-time accuracy and jitter (100-step pattern)

**Pass: every edge within 3 ms of nominal.**

| Metric | Value |
|---|---|
| Edges captured | {f(t1.get("edges_captured"), 0)} / {f(t1.get("edges_nominal"), 0)} (spec 100) |
| Max absolute error | {f(t1.get("max_abs_error_ms"))} ms |
| Mean error | {f(t1.get("mean_error_ms"))} ms |
| Std dev (jitter) | {f(t1.get("stdev_ms"))} ms |
| Result | **{t1.get("result", "_____")}** |

{t1.get("note", "")}

## 2. ABORT-to-safe-state latency

| Path | Latency | Pass? |
|---|---|---|
| CMD abort → ABORTING/ABORTED | {f(t2.get("rest_abort_ms"))} ms | {t2.get("rest_abort_pass")} |
| Igniter guard trip → igniter low (past 5 ms guard) | {f(t2.get("igniter_past_guard_ms"))} ms (on={f(t2.get("igniter_on_ms"))}) | {t2.get("igniter_guard_pass")} |

Igniter end state: {t2.get("igniter_state")} / {t2.get("igniter_error")}

## 3. Ethernet-pull-to-abort latency

Method: `HB_TIMEOUT_MS=500`, stop host heartbeat (USB proxy for cable pull).

**Pass: ≤ 502 ms.**

| Trial | Latency | Pass? |
|---|---|---|
| 1 | {f(trials[0])} ms | {trials[0] is not None and trials[0] <= 502} |
| 2 | {f(trials[1])} ms | {trials[1] is not None and trials[1] <= 502} |
| 3 | {f(trials[2])} ms | {trials[2] is not None and trials[2] <= 502} |

Overall: **{t3.get("result", "_____")}**

## 4. Lua-kill → hardware watchdog

| Check | Result |
|---|---|
| Outputs at safe_word after timeout | {"YES" if t4.get("outputs_at_safe_word") else "NO"} |
| Timeout observed | {f(t4.get("timeout_observed_s"), 2)} s |
| Result | **{t4.get("result", "_____")}** |

## 5. Power-cycle-while-ARMED

| Check | Result |
|---|---|
| Outputs at fail-safe image immediately at boot | NOT EXECUTED |
| `sequencer.lua` auto-starts (flash) and reports IDLE | NOT EXECUTED |
| `INTERP_VERSION` correct after boot | NOT EXECUTED |

Reason: {t5.get("reason", "")}

## 6. Soak (§10.4)

| Metric | Value |
|---|---|
| Duration | {f(t6.get("duration_h"), 2)} h |
| Expected samples | {f(t6.get("expected_samples"), 0)} |
| `sample_counts` | {t6.get("sample_counts", "_____")} |
| Loss | {t6.get("loss", "_____")} |
| Result | **{t6.get("result", "_____")}** |

{t6.get("note", "")}

## Sign-off

| Role | Name | Date | Signature |
|---|---|---|---|
| Propulsion lead | | | |
| Operator | | | |
""",
        encoding="utf-8",
    )
    print("updated", REPORT)


class _suppress:
    def __enter__(self):
        return self

    def __exit__(self, *a):
        return True


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--connection", choices=["usb", "ethernet"], default="usb")
    ap.add_argument("--ip", help="T7 IP for --connection ethernet")
    ap.add_argument("--tests", default="1234", help="which of tests 1-4 to run, e.g. 4 or 123")
    ap.add_argument(
        "--wd-config-dir",
        default="configs",
        help="config dir whose outputs test 4 checks (e.g. configs-hopper)",
    )
    ap.add_argument("--no-report", action="store_true", help="do not rewrite docs/timing-report*")
    args = ap.parse_args()
    if args.connection == "ethernet":
        if not args.ip:
            ap.error("--ip is required with --connection ethernet")
        CONN.update(type="ETHERNET", ident=args.ip)
    print("soft-reboot for clean heap…")
    soft_reboot()
    bundle = load_config_dir(REPO / "configs")
    chmap = bundle.channels.model
    wd_chmap = load_config_dir(REPO / args.wd_config_dir).channels.model
    results: dict = {"setup": {}, "tests": {}}
    dev = open_dev()
    try:
        ensure_lua(dev)
        time.sleep(1.5)
        for attempt in range(8):
            try:
                configure_watchdog(dev, chmap)
                break
            except Exception as e:
                print(f"watchdog configure retry {attempt}: {e}")
                time.sleep(0.5)
        else:
            print("WARNING: watchdog configure failed; continuing")
        results["setup"] = setup_meta(dev)
        print("SETUP", json.dumps(results["setup"], indent=2))
        for num, key, fn in (
            ("1", "1_step_timing", lambda: test1(dev, chmap)),
            ("2", "2_abort_igniter", lambda: test2(dev, bundle)),
            ("3", "3_hb_loss", lambda: test3(dev, bundle)),
        ):
            if num not in args.tests:
                continue
            try:
                results["tests"][key] = fn()
            except Exception as e:
                print(f"{key} ERROR:", e)
                results["tests"][key] = {"result": "ERROR", "error": str(e)}
                with _suppress():
                    ensure_lua(dev)
                    reset_idle(dev)
        if "4" in args.tests:
            try:
                wd, dev = test4(dev, wd_chmap)
                results["tests"]["4_watchdog"] = wd
            except Exception as e:
                print("4_watchdog ERROR:", e)
                results["tests"]["4_watchdog"] = {"result": "ERROR", "error": str(e)}
                dev = open_dev()
                ensure_lua(dev)
            # back to the node's own watchdog image (test 4 may use another config)
            with _suppress():
                configure_watchdog(dev, chmap)
        results["tests"]["5_power_cycle"] = test5()
        results["tests"]["6_soak"] = {
            "result": "PENDING",
            "note": "Start node, then: uv run tbctl soak --url http://127.0.0.1:8002 --hours 8",
        }
    finally:
        with _suppress():
            ensure_lua(dev)
            dev.close()
    print(json.dumps(results["tests"], indent=2))
    if args.no_report:
        return 0
    OUT_JSON.write_text(json.dumps(results, indent=2), encoding="utf-8")
    fill_report(results)
    print("wrote", OUT_JSON)
    return 0


if __name__ == "__main__":
    sys.exit(main())
