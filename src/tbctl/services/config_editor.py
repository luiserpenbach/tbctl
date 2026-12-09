"""Config-editor apply path: validated writes of channels.yaml with backup
and in-place hot-apply (roadmap v2 ground rules).

Guarded by the API layer (sequencer IDLE, not recording, control off).
The write order is fail-safe: nothing is persisted unless the new map
validates AND every existing sequence still cross-validates against it.
"""

from __future__ import annotations

import logging
import re
import time
from pathlib import Path

import yaml

from tbctl.config.loader import (
    _YamlLoader,
    load_channels,
    load_connectors,
    load_pid,
    load_sequence,
)
from tbctl.config.models import (
    ChannelMap,
    ConnectorMap,
    PidConfig,
    Sequence,
    cross_validate_pid,
    cross_validate_sequence,
    output_bit,
)
from tbctl.services.compiler import CompiledSequence, compile_sequence

log = logging.getLogger(__name__)

BACKUP_KEEP = 20


def backup_file(path: Path) -> Path | None:
    """Snapshot a config file into configs/.backups/, pruning old copies."""
    if not path.is_file():
        return None
    # configs/<file>.yaml -> configs/.backups ; configs/<sub>/<file>.yaml too
    root = path.parent
    if root.name in ("dashboards", "sequences", "pid", "checklists"):
        root = root.parent
    backups = root / ".backups"
    backups.mkdir(parents=True, exist_ok=True)
    stamp = time.strftime("%Y%m%d-%H%M%S", time.gmtime())
    dest = backups / f"{path.stem}.{stamp}{path.suffix}"
    dest.write_bytes(path.read_bytes())
    old = sorted(backups.glob(f"{path.stem}.*{path.suffix}"))
    for stale in old[:-BACKUP_KEEP]:
        stale.unlink(missing_ok=True)
    return dest


def validate_channels_payload(ctx, payload: dict) -> tuple[ChannelMap, list[str]]:
    """Parse + cross-check an edited channel config. Returns (model, errors)."""
    chmap = ChannelMap.model_validate(payload)  # raises ValidationError -> 422
    errors: list[str] = []
    for name, loaded in ctx.bundle.sequences.items():
        for msg in cross_validate_sequence(loaded.model, chmap):
            errors.append(f"sequence {name}: {msg}")
    for name, loaded in ctx.bundle.pids.items():
        for msg in cross_validate_pid(loaded.model, chmap):
            errors.append(f"pid {name}: {msg}")
    if ctx.bundle.review is not None:
        from tbctl.config.models import cross_validate_review

        for msg in cross_validate_review(ctx.bundle.review.model, chmap):
            errors.append(f"review: {msg}")
    return chmap, errors


async def apply_channels(ctx, chmap: ChannelMap, payload: dict) -> dict:
    """Write channels.yaml and hot-apply the new map across all services."""
    path = ctx.bundle.channels.path
    backup = backup_file(path)
    path.write_text(yaml.safe_dump(payload, sort_keys=False))
    new_loaded = load_channels(path)  # re-read for canonical sha256

    await ctx.acq.stop()
    ctx.bundle.channels = new_loaded
    ctx.device_mgr.update_chmap(new_loaded.model)
    ctx.device_mgr.rebuild_sim_backend()
    ctx.manual._chmap = new_loaded.model
    ctx.recorder._chmap = new_loaded.model
    ctx.acq.reconfigure(new_loaded.model)
    await ctx.acq.start()

    ctx.events.log(
        "channels_saved",
        sha256=new_loaded.sha256[:16],
        backup=str(backup) if backup else None,
        channels=len(new_loaded.model.channels),
    )
    log.info(
        "channels.yaml applied (%d channels), stream restarted", len(new_loaded.model.channels)
    )
    return {"ok": True, "sha256": new_loaded.sha256, "backup": str(backup) if backup else None}


def apply_connectors(ctx, cmap: ConnectorMap) -> dict:
    """Write connectors.yaml (connector label -> T7 pin) and adopt it.

    The map is a lookup for people; the node never reads it, so nothing is
    restarted and the device is not touched.
    """
    path = ctx.config_dir / "connectors.yaml"
    backup = backup_file(path)
    header = "# Connector label on the electronics box -> T7 pin. Edited in Settings > Channels.\n"
    path.write_text(header + yaml.safe_dump({"connectors": dict(cmap.connectors)}, sort_keys=False))
    new_loaded = load_connectors(path)
    ctx.bundle.connectors = new_loaded
    ctx.events.log(
        "connectors_saved",
        sha256=new_loaded.sha256[:16],
        backup=str(backup) if backup else None,
        connectors=len(new_loaded.model.connectors),
    )
    log.info("connectors.yaml saved (%d labels)", len(new_loaded.model.connectors))
    return {"ok": True, "sha256": new_loaded.sha256, "backup": str(backup) if backup else None}


def _set_device_keys(text: str, changes: dict[str, str]) -> str | None:
    """Replace values of existing keys in the top-level `device:` block,
    keeping every other character (comments, layout). None = cannot do it."""
    lines = text.split("\n")
    start = next((i for i, ln in enumerate(lines) if re.match(r"^device:\s*(#.*)?$", ln)), None)
    if start is None:
        return None
    todo = dict(changes)
    for i in range(start + 1, len(lines)):
        ln = lines[i]
        if ln.strip() and not ln[0].isspace() and not ln.startswith("#"):
            break  # next top-level key
        m = re.match(r"^(\s+)(\w+)(:\s*)([^#\r]*?)(\s*(?:#.*)?\r?)$", ln)
        if m and m.group(2) in todo:
            lines[i] = m.group(1) + m.group(2) + m.group(3) + todo.pop(m.group(2)) + m.group(5)
    return None if todo else "\n".join(lines)


def persist_connection(ctx, mode: str, ip: str | None) -> dict:
    """Make a successful usb/ethernet switch the start-up default.

    Only `device.connection` (and `device.ip` for ethernet) change in
    channels.yaml. Acquisition is not touched: the caller has just switched.
    Returns {"saved": bool, "backup": ..., "error": ...}; never raises.
    """
    if mode not in ("usb", "ethernet"):
        return {"saved": False}
    loaded = ctx.bundle.channels
    dev = loaded.model.device
    changes: dict[str, str] = {}
    if dev.connection != mode:
        changes["connection"] = mode
    if mode == "ethernet" and ip and ip != dev.ip:
        changes["ip"] = ip
    if not changes:
        return {"saved": False}
    path = loaded.path
    try:
        text = path.read_bytes().decode("utf-8")  # bytes: keep the line endings
        data = yaml.load(text, Loader=_YamlLoader)
        data["device"] = {**data["device"], **changes}
        ChannelMap.model_validate(data)  # e.g. a malformed IP: leave the file alone
        new_text = _set_device_keys(text, changes)
        if new_text is None or yaml.load(new_text, Loader=_YamlLoader) != data:
            new_text = yaml.safe_dump(data, sort_keys=False)  # same path as the channel editor
        backup = backup_file(path)
        path.write_bytes(new_text.encode("utf-8"))
        new_loaded = load_channels(path)
    except Exception as e:
        log.warning("connection %s not saved as start-up default: %s", mode, e)
        return {"saved": False, "error": str(e)}
    ctx.bundle.channels = new_loaded
    ctx.device_mgr.update_chmap(new_loaded.model)
    # runs are stamped with the hash of the file as it now is on disk
    ctx.recorder._channels_sha = new_loaded.sha256
    ctx.events.log(
        "connection_default_saved",
        sha256=new_loaded.sha256[:16],
        backup=str(backup) if backup else None,
        **changes,
    )
    log.info("channels.yaml: start-up connection is now %s", changes)
    return {"saved": True, "backup": str(backup) if backup else None}


# ---------------------------------------------------------------------------
# sequence editor (roadmap v2 phase 12)
# ---------------------------------------------------------------------------


def compile_sequence_payload(ctx, payload: dict) -> tuple[Sequence, CompiledSequence]:
    """Parse + compile an edited sequence against the live channel map.

    Raises pydantic.ValidationError (model errors) or CompileError
    (cross-validation / word-expansion errors) — the API maps both to 422.
    """
    seq = Sequence.model_validate(payload)
    compiled = compile_sequence(seq, ctx.bundle.channels.model)
    return seq, compiled


def sequence_timeline(ctx, compiled: CompiledSequence) -> dict:
    """Compiled table -> per-output lane data for the editor's preview.

    What the preview shows is literally the words that fire: full-state
    carry-forward words (D7), not the sparse YAML rows.
    """
    chmap = ctx.bundle.channels.model
    return {
        "outputs": [
            {
                "tag": c.tag,
                "bit": output_bit(c.hw),
                "kind": c.kind,
                "active_level": chmap.active_level(c),
            }
            for c in chmap.outputs()
        ],
        "safe_word": compiled.table.safe_word,
        "duration_ms": compiled.duration_ms,
        "abort_duration_ms": compiled.abort_duration_ms,
        "steps": [{"t_ms": s.t_ms, "word": s.dio_word} for s in compiled.table.steps],
        "abort": [{"t_ms": s.t_ms, "word": s.dio_word} for s in compiled.table.abort],
    }


def apply_sequence(ctx, name: str, payload: dict) -> dict:
    """Write configs/sequences/<name>.yaml (backing up any existing copy)
    and reload it into the bundle. Caller has already compiled the payload."""
    path = ctx.config_dir / "sequences" / f"{name}.yaml"
    path.parent.mkdir(parents=True, exist_ok=True)
    backup = backup_file(path)
    path.write_text(yaml.safe_dump(payload, sort_keys=False))
    new_loaded = load_sequence(path, ctx.bundle.channels.model)
    ctx.bundle.sequences[name] = new_loaded

    ctx.events.log(
        "sequence_saved",
        sequence=name,
        sha256=new_loaded.sha256[:16],
        backup=str(backup) if backup else None,
    )
    log.info("sequence %s saved (%d steps)", name, len(new_loaded.model.steps))
    return {"ok": True, "sha256": new_loaded.sha256, "backup": str(backup) if backup else None}


# ---------------------------------------------------------------------------
# P&ID editor (roadmap v2 phase 13)
# ---------------------------------------------------------------------------

# Uploaded backgrounds are rendered inline in the operator client, so refuse
# anything that could execute or embed foreign content.
_SVG_FORBIDDEN = re.compile(
    r"<\s*script|<\s*foreignObject|<\s*iframe|<\s*embed|<\s*object"
    r"|\son[a-z]+\s*=|javascript:",
    re.IGNORECASE,
)
SVG_MAX_BYTES = 2 * 1024 * 1024


def sanitize_svg(content: str) -> list[str]:
    """Returns a list of problems; [] = safe to store."""
    problems = []
    if len(content.encode()) > SVG_MAX_BYTES:
        problems.append(f"SVG larger than {SVG_MAX_BYTES // 1024} KiB")
    if "<svg" not in content[:4096].lower():
        problems.append("not an SVG document (no <svg> root)")
    if m := _SVG_FORBIDDEN.search(content):
        problems.append(f"forbidden SVG content: {m.group(0).strip()!r}")
    return problems


def validate_pid_payload(ctx, payload: dict) -> tuple[PidConfig, list[str]]:
    """Parse + cross-check an edited P&ID. Returns (model, errors)."""
    pid = PidConfig.model_validate(payload)  # raises ValidationError -> 422
    errors = cross_validate_pid(pid, ctx.bundle.channels.model)
    if pid.background is not None:
        asset = ctx.config_dir / "pid" / "assets" / pid.background
        if not asset.is_file():
            errors.append(f"background asset {pid.background!r} is not uploaded")
    return pid, errors


def apply_pid(ctx, name: str, payload: dict) -> dict:
    """Write configs/pid/<name>.yaml (backing up any existing copy) and
    reload it into the bundle. Caller has already validated the payload."""
    path = ctx.config_dir / "pid" / f"{name}.yaml"
    path.parent.mkdir(parents=True, exist_ok=True)
    backup = backup_file(path)
    path.write_text(yaml.safe_dump(payload, sort_keys=False))
    new_loaded = load_pid(path, ctx.bundle.channels.model)
    ctx.bundle.pids[name] = new_loaded

    ctx.events.log(
        "pid_saved",
        pid=name,
        sha256=new_loaded.sha256[:16],
        backup=str(backup) if backup else None,
        elements=len(new_loaded.model.elements),
    )
    log.info("pid %s saved (%d elements)", name, len(new_loaded.model.elements))
    return {"ok": True, "sha256": new_loaded.sha256, "backup": str(backup) if backup else None}
