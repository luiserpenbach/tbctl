"""`tbctl-node`: asyncio composition root (spec §3).

Wires config -> device (real or simulator) -> acquisition -> API and runs
uvicorn. `--sim` swaps in the MockDevice with zero other changes (§9).
"""

from __future__ import annotations

import argparse
import asyncio
import logging
import socket
import subprocess
import sys
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from pathlib import Path

import uvicorn
from fastapi import FastAPI

from tbctl.config.loader import ConfigBundle, ConfigError, load_config_dir
from tbctl.services.acquisition import AcquisitionService
from tbctl.services.autorecord import AutoRecord
from tbctl.services.events import EventLog
from tbctl.services.manual_control import ManualControl
from tbctl.services.recorder import Recorder
from tbctl.services.sequencer import SequencerService

log = logging.getLogger(__name__)


def _git_hash() -> str:
    try:
        return subprocess.run(
            ["git", "rev-parse", "--short", "HEAD"],
            capture_output=True,
            text=True,
            timeout=5,
            check=True,
            cwd=Path(__file__).parent,
        ).stdout.strip()
    except Exception:
        return "unknown"


@dataclass
class NodeContext:
    bundle: ConfigBundle
    iface: object  # DeviceInterface
    acq: AcquisitionService
    events: EventLog
    recorder: Recorder
    auto_record: AutoRecord
    sequencer: SequencerService
    manual: ManualControl
    device_mgr: object  # DeviceManager
    sim: bool
    config_dir: Path
    control_enabled: bool = False
    data_dir: Path = field(default_factory=lambda: Path("data/runs"))
    # active pre-test checklist: {"name": str, "items": [str], "checked": [bool]}
    checklist: dict | None = None


def build_context(
    config_dir: Path,
    sim: bool,
    data_dir: Path | None = None,
    log_dir: Path | None = None,
) -> NodeContext:
    from tbctl.services.device_manager import DeviceManager, SwitchableDevice

    bundle = load_config_dir(config_dir)
    chmap = bundle.channels.model
    if sim:
        from tbctl.hw.ljm_mock import MockDevice

        backend = MockDevice(chmap, plant=bundle.sim.model if bundle.sim else None)
        mode = "sim"
    else:
        from tbctl.hw.ljm_iface import LjmDevice

        conn, ident = chmap.device.ljm_open_args()
        backend = LjmDevice(ident, conn)
        mode = "usb" if chmap.device.connection == "usb" else "ethernet"
    iface = SwitchableDevice(backend)
    acq = AcquisitionService(chmap, iface)
    data_dir = data_dir or Path("data/runs")
    events = EventLog(log_dir or Path("logs"))
    recorder = Recorder(chmap, bundle.channels.sha256, acq, data_dir, _git_hash())
    events.add_sink(recorder.on_event)
    sequencer = SequencerService(bundle, iface, acq, events)
    auto_record = AutoRecord(recorder, events)
    sequencer.on_armed = auto_record.on_armed
    sequencer.on_finished = auto_record.on_finished
    manual = ManualControl(chmap, iface, events)
    device_mgr = DeviceManager(
        chmap, iface, acq, events, mode, bundle.sim.model if bundle.sim else None
    )
    ctx = NodeContext(
        device_mgr=device_mgr,
        bundle=bundle,
        iface=iface,
        acq=acq,
        events=events,
        recorder=recorder,
        auto_record=auto_record,
        sequencer=sequencer,
        manual=manual,
        sim=sim,
        config_dir=config_dir,
        data_dir=data_dir,
    )

    def _post_stop_review(run) -> None:
        """Evaluate review rules against the just-closed run (Sift-style
        automated data review); reads ctx.bundle so hot-applied config edits
        are picked up."""
        from tbctl.services.annotations import replace_rule_annotations
        from tbctl.services.review import evaluate_run, store_report

        review = ctx.bundle.review
        if review is None or not review.model.rules:
            return
        report = evaluate_run(review.model, run.path)
        store_report(run.path, report)
        replace_rule_annotations(run.path, report)
        events.log("run_report", run_id=run.run_id, **report["summary"])

    recorder.on_stop = _post_stop_review

    async def _on_stream_restart(gap_start: float, gap_end: float) -> None:
        """Record the outage, then check the sequencer survived it: a USB pull
        power-cycles a bus-powered T7, which only restarts sequencer.lua if a
        script was saved to flash."""
        from tbctl.hw.registers_gen import INTERP_VERSION, REG_NAME
        from tbctl.seqtable import MIN_INTERP_VERSION

        events.log(
            "stream_restart",
            gap_start=gap_start,
            gap_end=gap_end,
            gap_s=round(gap_end - gap_start, 3),
        )
        try:
            v = int(await asyncio.to_thread(iface.read_name, REG_NAME["INTERP_VERSION"]))
        except Exception as e:
            log.error("interp_version check after stream restart failed: %s", e)
            return
        if not MIN_INTERP_VERSION <= v <= INTERP_VERSION:
            log.error(
                "sequencer.lua not running after stream restart (interp_version %d, "
                "expected %d): run `tbctl deploy-lua` before sequencing",
                v,
                INTERP_VERSION,
            )
            events.log("lua_not_running", interp_version=v, expected=INTERP_VERSION)
            return
        if sim:
            return
        # A T7 that power-cycled (e.g. moved to another supply) boots with every
        # DIO an input: the pull-ups read "open" and nothing drives the valve
        # inputs. Put the outputs back to the fail-safe image, only while IDLE.
        from tbctl.hw.registers_gen import SeqState
        from tbctl.hw.watchdog import restore_safe_outputs_after_reset

        try:
            if await asyncio.to_thread(sequencer.state) != SeqState.IDLE:
                return
            restored = await asyncio.to_thread(
                restore_safe_outputs_after_reset, iface, ctx.bundle.channels.model
            )
        except Exception as e:
            log.error("restoring fail-safe outputs after stream restart failed: %s", e)
            return
        if restored:
            events.log("outputs_restored", reason="device_reset")

    acq.add_restart_hook(_on_stream_restart)
    return ctx


def build_app(ctx: NodeContext) -> FastAPI:
    from tbctl.api import rest, ws

    hub = ws.WsHub(ctx)

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        loop = asyncio.get_running_loop()

        def ws_sink(record: dict) -> None:
            loop.call_soon_threadsafe(lambda: loop.create_task(hub.broadcast_event(**record)))

        remove_sink = ctx.events.add_sink(ws_sink)
        ctx.iface.open()
        if not ctx.sim:
            # real T7: verify the deployed interpreter and arm the hardware
            # watchdog (safety layer 2) before anything else touches DIO
            from tbctl.hw.registers_gen import SeqState
            from tbctl.hw.watchdog import apply_safe_outputs, configure_watchdog

            await asyncio.to_thread(ctx.sequencer.check_interp_version)
            await asyncio.to_thread(configure_watchdog, ctx.iface, ctx.bundle.channels.model)
            # defined output state: never-used lines would otherwise float as
            # inputs (pull-up reads "open"). Only while nothing is loaded.
            seq_state = await asyncio.to_thread(ctx.sequencer.state)
            if seq_state == SeqState.IDLE:
                await asyncio.to_thread(apply_safe_outputs, ctx.iface, ctx.bundle.channels.model)
            else:
                log.warning("sequencer %s at start: outputs left as they are", seq_state.name)
        await ctx.acq.start()
        hub.start()
        log.info(
            "node up: %s device, %d channels, stream %.0f Hz",
            "sim" if ctx.sim else "T7",
            len(ctx.bundle.channels.model.channels),
            ctx.acq.scan_rate_hz,
        )
        try:
            yield
        finally:
            await ctx.sequencer.shutdown()
            await ctx.auto_record.shutdown()
            if ctx.recorder.active:
                await ctx.recorder.stop_run()
            remove_sink()
            await hub.stop()
            await ctx.acq.stop()
            ctx.iface.close()

    app = FastAPI(title="tbctl-node", lifespan=lifespan)
    app.state.ctx = ctx
    app.state.hub = hub
    app.include_router(rest.build_router(ctx))
    app.include_router(ws.build_router(ctx, hub))

    # serve the built frontend (frontend/dist) when present, so the Pi needs
    # no separate web server — the browser just hits http://<pi>:8000/
    dist = Path(__file__).resolve().parents[2] / "frontend" / "dist"
    if dist.is_dir():
        from fastapi.staticfiles import StaticFiles

        app.mount("/", StaticFiles(directory=dist, html=True), name="frontend")
    return app


def _listen_socket(host: str, port: int) -> socket.socket:
    """A bound TCP socket for one listen address (uvicorn listens on it)."""
    sock = socket.socket(socket.AF_INET6 if ":" in host else socket.AF_INET, socket.SOCK_STREAM)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    sock.bind((host, port))
    return sock


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="tbctl-node", description="testbench control node")
    parser.add_argument("--config-dir", default="configs")
    parser.add_argument("--sim", action="store_true", help="run against the built-in simulator")
    parser.add_argument(
        "--host",
        action="append",
        help="listen address, repeatable (default 0.0.0.0). On the bench node use "
        "127.0.0.1 plus the bench-LAN address so a second interface (Wi-Fi) "
        "never exposes the API",
    )
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--log-level", default="info")
    parser.add_argument("--data-dir", default="data/runs", help="run HDF5 directory (USB SSD)")
    parser.add_argument("--log-dir", default="logs", help="event JSONL directory")
    args = parser.parse_args(argv)

    logging.basicConfig(
        level=args.log_level.upper(),
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )
    try:
        ctx = build_context(
            Path(args.config_dir),
            args.sim,
            data_dir=Path(args.data_dir),
            log_dir=Path(args.log_dir),
        )
    except ConfigError as e:
        print(f"config invalid:\n{e}", file=sys.stderr)
        return 1
    app = build_app(ctx)
    sockets = []
    for host in args.host or ["0.0.0.0"]:
        try:
            sockets.append(_listen_socket(host, args.port))
        except OSError as e:
            # an address that is not up yet (cable out at boot) fails here;
            # systemd restarts the node until it is
            print(f"cannot listen on {host}:{args.port}: {e}", file=sys.stderr)
            return 1
    server = uvicorn.Server(uvicorn.Config(app, port=args.port, log_level=args.log_level))
    server.run(sockets=sockets)
    return 0


if __name__ == "__main__":
    sys.exit(main())
