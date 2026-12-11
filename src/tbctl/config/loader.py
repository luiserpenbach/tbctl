"""YAML loading + validation + SHA256 hashing (spec D12).

Every loaded file's SHA256 (over raw bytes, exactly as on disk) is carried
alongside the parsed model so it can be stamped into run metadata.
"""

from __future__ import annotations

import hashlib
from dataclasses import dataclass, field
from pathlib import Path

import yaml
from pydantic import ValidationError

from tbctl.config.models import (
    ChannelMap,
    ConnectorMap,
    Dashboard,
    PidConfig,
    ReviewConfig,
    Sequence,
    SimConfig,
    cross_validate_connectors,
    cross_validate_pid,
    cross_validate_review,
    cross_validate_sequence,
    cross_validate_sim,
)


class ConfigError(Exception):
    """A config file failed to load or validate. str() is human-readable."""


class _YamlLoader(yaml.SafeLoader):
    """SafeLoader minus YAML 1.1's on/off/yes/no booleans.

    Operators write `fail_safe: off` and `igniter.main: on`; those must stay
    strings. Only true/false (any case) remain booleans.
    """


for _ch in "OoYyNn":
    if _ch in _YamlLoader.yaml_implicit_resolvers:
        _YamlLoader.yaml_implicit_resolvers[_ch] = [
            (tag, regexp)
            for tag, regexp in _YamlLoader.yaml_implicit_resolvers[_ch]
            if tag != "tag:yaml.org,2002:bool"
        ]


@dataclass(frozen=True)
class Loaded[T]:
    model: T
    sha256: str
    path: Path


def _read_yaml(path: Path) -> tuple[dict, str]:
    try:
        raw = path.read_bytes()
    except OSError as e:
        raise ConfigError(f"{path}: {e}") from e
    sha = hashlib.sha256(raw).hexdigest()
    try:
        data = yaml.load(raw, Loader=_YamlLoader)
    except yaml.YAMLError as e:
        raise ConfigError(f"{path}: YAML parse error: {e}") from e
    if not isinstance(data, dict):
        raise ConfigError(f"{path}: top level must be a mapping")
    return data, sha


def _format_validation_error(path: Path, e: ValidationError) -> str:
    lines = [f"{path}: {e.error_count()} validation error(s)"]
    for err in e.errors():
        loc = ".".join(str(x) for x in err["loc"])
        lines.append(f"  {loc}: {err['msg']}")
    return "\n".join(lines)


def load_channels(path: Path) -> Loaded[ChannelMap]:
    data, sha = _read_yaml(path)
    try:
        return Loaded(ChannelMap.model_validate(data), sha, path)
    except ValidationError as e:
        raise ConfigError(_format_validation_error(path, e)) from e


def load_sequence(path: Path, chmap: ChannelMap | None = None) -> Loaded[Sequence]:
    data, sha = _read_yaml(path)
    try:
        seq = Sequence.model_validate(data)
    except ValidationError as e:
        raise ConfigError(_format_validation_error(path, e)) from e
    if chmap is not None and (errors := cross_validate_sequence(seq, chmap)):
        raise ConfigError("\n".join(f"{path}: {msg}" for msg in errors))
    return Loaded(seq, sha, path)


def load_dashboard(path: Path) -> Loaded[Dashboard]:
    data, sha = _read_yaml(path)
    try:
        return Loaded(Dashboard.model_validate(data), sha, path)
    except ValidationError as e:
        raise ConfigError(_format_validation_error(path, e)) from e


def load_pid(path: Path, chmap: ChannelMap | None = None) -> Loaded[PidConfig]:
    data, sha = _read_yaml(path)
    try:
        pid = PidConfig.model_validate(data)
    except ValidationError as e:
        raise ConfigError(_format_validation_error(path, e)) from e
    if chmap is not None and (errors := cross_validate_pid(pid, chmap)):
        raise ConfigError("\n".join(f"{path}: {msg}" for msg in errors))
    return Loaded(pid, sha, path)


def load_review(path: Path, chmap: ChannelMap | None = None) -> Loaded[ReviewConfig]:
    data, sha = _read_yaml(path)
    try:
        cfg = ReviewConfig.model_validate(data)
    except ValidationError as e:
        raise ConfigError(_format_validation_error(path, e)) from e
    if chmap is not None and (errors := cross_validate_review(cfg, chmap)):
        raise ConfigError("\n".join(f"{path}: {msg}" for msg in errors))
    return Loaded(cfg, sha, path)


def load_sim(path: Path, chmap: ChannelMap | None = None) -> Loaded[SimConfig]:
    data, sha = _read_yaml(path)
    try:
        cfg = SimConfig.model_validate(data)
    except ValidationError as e:
        raise ConfigError(_format_validation_error(path, e)) from e
    if chmap is not None and (errors := cross_validate_sim(cfg, chmap)):
        raise ConfigError("\n".join(f"{path}: {msg}" for msg in errors))
    return Loaded(cfg, sha, path)


def load_connectors(path: Path) -> Loaded[ConnectorMap]:
    """connectors.yaml: connector label -> T7 pin. An empty file is an empty map."""
    try:
        raw = path.read_bytes()
    except OSError as e:
        raise ConfigError(f"{path}: {e}") from e
    try:
        data = yaml.load(raw, Loader=_YamlLoader)
    except yaml.YAMLError as e:
        raise ConfigError(f"{path}: YAML parse error: {e}") from e
    if data is None:
        data = {}
    if not isinstance(data, dict):
        raise ConfigError(f"{path}: top level must be a mapping")
    if data.get("connectors") is None:
        data = {**data, "connectors": {}}
    try:
        return Loaded(ConnectorMap.model_validate(data), hashlib.sha256(raw).hexdigest(), path)
    except ValidationError as e:
        raise ConfigError(_format_validation_error(path, e)) from e


@dataclass
class ConfigBundle:
    channels: Loaded[ChannelMap]
    sequences: dict[str, Loaded[Sequence]] = field(default_factory=dict)
    dashboards: dict[str, Loaded[Dashboard]] = field(default_factory=dict)
    pids: dict[str, Loaded[PidConfig]] = field(default_factory=dict)
    review: Loaded[ReviewConfig] | None = None
    sim: Loaded[SimConfig] | None = None  # simulator plant model, --sim only
    connectors: Loaded[ConnectorMap] | None = None  # box label -> T7 pin, for people only


def load_config_dir(config_dir: Path) -> ConfigBundle:
    """Load and validate an entire config directory; raise on the first
    channels.yaml problem, collect everything else."""
    channels = load_channels(config_dir / "channels.yaml")
    bundle = ConfigBundle(channels=channels)
    errors: list[str] = []
    review_path = config_dir / "review.yaml"
    if review_path.is_file():
        try:
            bundle.review = load_review(review_path, channels.model)
        except ConfigError as e:
            errors.append(str(e))
    sim_path = config_dir / "sim.yaml"
    if sim_path.is_file():
        try:
            bundle.sim = load_sim(sim_path, channels.model)
        except ConfigError as e:
            errors.append(str(e))
    connectors_path = config_dir / "connectors.yaml"
    if connectors_path.is_file():
        try:
            bundle.connectors = load_connectors(connectors_path)
            errors.extend(
                f"{connectors_path}: {m}"
                for m in cross_validate_connectors(bundle.connectors.model, channels.model)
            )
        except ConfigError as e:
            errors.append(str(e))
    for sub, loader, target in (
        ("sequences", load_sequence, bundle.sequences),
        ("dashboards", load_dashboard, bundle.dashboards),
        ("pid", load_pid, bundle.pids),
    ):
        d = config_dir / sub
        if not d.is_dir():
            continue
        for path in sorted(d.glob("*.yaml")):
            try:
                if loader in (load_sequence, load_pid):
                    loaded = loader(path, channels.model)
                else:
                    loaded = loader(path)
                name = loaded.model.name
                if name in target:
                    errors.append(f"{path}: duplicate {sub.rstrip('s')} name {name!r}")
                else:
                    target[name] = loaded
            except ConfigError as e:
                errors.append(str(e))
    if errors:
        raise ConfigError("\n".join(errors))
    return bundle
