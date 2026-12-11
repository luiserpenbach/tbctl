"""connectors.yaml (box label -> T7 pin) and the persisted start-up connection."""

import asyncio
import shutil

import httpx
import pytest
import yaml
from pydantic import ValidationError

from tbctl.config.loader import ConfigError, load_config_dir, load_connectors
from tbctl.config.models import ConnectorMap
from tbctl.node import build_app, build_context
from tests.conftest import CONFIGS

# ---------------------------------------------------------------- model


def test_connector_map_accepts_every_pin_kind():
    m = ConnectorMap.model_validate(
        {
            "connectors": {
                "SEN-A1": "AIN48",
                "SEN 2/b_x.1": "AIN127",
                "VLV-1": "FIO0",
                "VLV-2": "EIO7",
                "VLV-3": "CIO3",
                "VLV-4": "DAC1",
            }
        }
    )
    assert m.connectors["SEN-A1"] == "AIN48"
    assert ConnectorMap.model_validate({}).connectors == {}


@pytest.mark.parametrize(
    "pin", ["AIN128", "FIO8", "EIO8", "CIO4", "DAC2", "MIO0", "ain0", "X1", ""]
)
def test_connector_map_rejects_bad_pin(pin):
    with pytest.raises(ValidationError, match="SEN-1"):
        ConnectorMap.model_validate({"connectors": {"SEN-1": pin}})


@pytest.mark.parametrize("label", ["", "-SEN", " SEN", "SEN#1", "S" * 25, "SEN:1"])
def test_connector_map_rejects_bad_label(label):
    with pytest.raises(ValidationError, match="connector label"):
        ConnectorMap.model_validate({"connectors": {label: "AIN0"}})


def test_connector_map_rejects_duplicate_pin():
    with pytest.raises(ValidationError, match=r"more than one connector.*AIN3"):
        ConnectorMap.model_validate({"connectors": {"A": "AIN3", "B": "AIN3"}})


def test_connector_map_rejects_extra_keys():
    with pytest.raises(ValidationError):
        ConnectorMap.model_validate({"connectors": {}, "other": 1})


# --------------------------------------------------------------- loader


def test_bundle_loads_connectors_and_file_is_optional(tmp_path):
    cfg = tmp_path / "configs"
    shutil.copytree(CONFIGS, cfg)
    bundle = load_config_dir(cfg)
    assert bundle.connectors is not None
    assert bundle.connectors.model.connectors["VLV-1"] == "FIO0"
    # every example label points at a pin a channel uses
    used = {c.hw for c in bundle.channels.model.channels if hasattr(c, "hw")}
    assert set(bundle.connectors.model.connectors.values()) <= used

    (cfg / "connectors.yaml").unlink()
    assert load_config_dir(cfg).connectors is None


def test_bad_connectors_file_fails_validation(tmp_path):
    cfg = tmp_path / "configs"
    shutil.copytree(CONFIGS, cfg)
    (cfg / "connectors.yaml").write_text("connectors:\n  A: AIN0\n  B: AIN0\n")
    with pytest.raises(ConfigError, match=r"connectors.yaml"):
        load_config_dir(cfg)


def test_empty_connectors_file_is_an_empty_map(tmp_path):
    p = tmp_path / "connectors.yaml"
    p.write_text("# nothing yet\nconnectors:\n")
    assert load_connectors(p).model.connectors == {}


# ------------------------------------------------------------------ API


@pytest.fixture
async def client(tmp_path):
    cfg = tmp_path / "configs"
    shutil.copytree(CONFIGS, cfg)
    ctx = build_context(cfg, sim=True, data_dir=tmp_path / "runs", log_dir=tmp_path / "logs")
    app = build_app(ctx)
    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as c:
            c.ctx = ctx
            c.cfg = cfg
            yield c


async def test_get_connectors(client):
    body = (await client.get("/api/config/connectors")).json()
    assert body["connectors"]["SEN-1"] == "AIN0"


async def test_get_connectors_without_file(client):
    client.ctx.bundle.connectors = None
    assert (await client.get("/api/config/connectors")).json() == {"connectors": {}}


async def test_save_connectors_writes_backup_and_does_not_restart(client):
    await asyncio.sleep(0.3)
    backend = client.ctx.iface.backend
    count = client.ctx.acq.sample_count
    channels_before = (client.cfg / "channels.yaml").read_bytes()

    new = {"connectors": {"SEN-A3": "AIN50", "VLV-1": "FIO0"}}
    r = await client.post("/api/config/connectors", json=new)
    assert r.status_code == 200, r.text
    assert r.json()["ok"] and r.json()["backup"]

    assert yaml.safe_load((client.cfg / "connectors.yaml").read_text()) == new
    assert list((client.cfg / ".backups").glob("connectors.*.yaml"))
    assert (await client.get("/api/config/connectors")).json() == new
    assert client.ctx.bundle.connectors.model.connectors == new["connectors"]
    # nothing else moved: same backend, stream never restarted, channels.yaml as it was
    assert client.ctx.iface.backend is backend
    assert client.ctx.acq.running and client.ctx.acq.sample_count >= count
    assert (client.cfg / "channels.yaml").read_bytes() == channels_before
    events = (await client.get("/api/events")).json()["events"]
    assert any(e["event"] == "connectors_saved" for e in events)
    assert not any(e["event"] == "channels_saved" for e in events)


async def test_save_connectors_creates_missing_file(client):
    (client.cfg / "connectors.yaml").unlink()
    r = await client.post("/api/config/connectors", json={"connectors": {"X1": "AIN1"}})
    assert r.status_code == 200 and r.json()["backup"] is None
    assert load_connectors(client.cfg / "connectors.yaml").model.connectors == {"X1": "AIN1"}


@pytest.mark.parametrize(
    "connectors",
    [{"SEN-1": "AIN999"}, {"SEN-1": "PIN7"}, {"A": "FIO1", "B": "FIO1"}, {"bad#label": "AIN0"}],
)
async def test_save_connectors_rejects_invalid(client, connectors):
    before = (client.cfg / "connectors.yaml").read_bytes()
    r = await client.post("/api/config/connectors", json={"connectors": connectors})
    assert r.status_code == 422
    assert (client.cfg / "connectors.yaml").read_bytes() == before


async def test_save_connectors_guards(client):
    body = {"connectors": {"X1": "AIN1"}}
    await client.post("/api/control-mode", json={"enabled": True})
    r = await client.post("/api/config/connectors", json=body)
    assert r.status_code == 409 and "control mode" in r.json()["detail"]
    # sequencer not IDLE
    r = await client.post("/api/sequences/coldflow_v1/load")
    assert r.status_code == 200, r.text
    await client.post("/api/control-mode", json={"enabled": False})
    r = await client.post("/api/config/connectors", json=body)
    assert r.status_code == 409 and "must be IDLE" in r.json()["detail"]


# ------------------------------------------- persisted start-up connection


@pytest.fixture
def fake_t7(monkeypatch):
    """usb / ethernet 'devices' that are really simulators: no LJM, no T7."""
    from tbctl.hw.ljm_mock import MockDevice
    from tbctl.services.device_manager import DeviceManager

    monkeypatch.setattr(
        DeviceManager, "_build_backend", lambda self, mode, ip: MockDevice(self._chmap)
    )


def _device(cfg) -> dict:
    return yaml.safe_load((cfg / "channels.yaml").read_text(encoding="utf-8"))["device"]


async def test_connection_info_shows_watchdog_and_default(client):
    info = (await client.get("/api/connection")).json()
    assert info["watchdog_timeout_s"] == 5
    assert info["default"] == {"connection": "ethernet", "ip": "192.168.10.20"}


async def test_switch_to_usb_is_saved_as_default(client, fake_t7):
    before = (client.cfg / "channels.yaml").read_text(encoding="utf-8")
    stops = []
    orig_stop = client.ctx.acq.stop

    async def counting_stop():
        stops.append(1)
        await orig_stop()

    client.ctx.acq.stop = counting_stop
    r = await client.post("/api/connection", json={"mode": "usb"})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["mode"] == "usb" and body["default_saved"]["saved"] is True
    assert body["default"]["connection"] == "usb"
    assert len(stops) == 1  # the switch itself; saving does not restart acquisition

    after = (client.cfg / "channels.yaml").read_text(encoding="utf-8")
    # exactly one word changed: comments, layout and every other value survive
    assert after == before.replace("connection: ethernet ", "connection: usb ", 1)
    assert _device(client.cfg) == {
        "ip": "192.168.10.20",
        "connection": "usb",
        "watchdog_timeout_s": 5,
        "record_outputs": True,
        "mux80": True,
    }
    assert list((client.cfg / ".backups").glob("channels.*.yaml"))
    assert client.ctx.bundle.channels.model.device.connection == "usb"
    assert client.ctx.bundle.channels.model.device.watchdog_timeout_s == 5
    # a restart would now come up on USB
    assert load_config_dir(client.cfg).channels.model.device.ljm_open_args() == ("USB", "ANY")


async def test_switch_to_ethernet_saves_ip(client, fake_t7):
    r = await client.post("/api/connection", json={"mode": "ethernet", "ip": "10.0.0.7"})
    assert r.status_code == 200, r.text
    assert r.json()["default_saved"]["saved"] is True
    dev = _device(client.cfg)
    assert dev["connection"] == "ethernet" and dev["ip"] == "10.0.0.7"
    assert dev["watchdog_timeout_s"] == 5 and dev["record_outputs"] is True


async def test_unchanged_connection_does_not_rewrite(client, fake_t7):
    path = client.cfg / "channels.yaml"
    before = path.read_bytes()
    r = await client.post("/api/connection", json={"mode": "ethernet", "ip": "192.168.10.20"})
    assert r.status_code == 200, r.text
    assert r.json()["default_saved"] == {"saved": False}
    r = await client.post("/api/connection", json={"mode": "ethernet"})
    assert r.json()["default_saved"] == {"saved": False}
    assert path.read_bytes() == before
    assert not (client.cfg / ".backups").exists()


async def test_switch_to_sim_is_never_saved(client, fake_t7):
    path = client.cfg / "channels.yaml"
    await client.post("/api/connection", json={"mode": "usb"})
    saved = path.read_bytes()
    r = await client.post("/api/connection", json={"mode": "sim"})
    assert r.status_code == 200 and r.json()["default_saved"] == {"saved": False}
    assert path.read_bytes() == saved
    assert _device(client.cfg)["connection"] == "usb"


async def test_failed_switch_is_not_saved(client, monkeypatch):
    from tbctl.hw.ljm_iface import DeviceError, LjmDevice

    def no_device(self):
        raise DeviceError("LJME_DEVICE_NOT_FOUND")

    monkeypatch.setattr(LjmDevice, "open", no_device)
    before = (client.cfg / "channels.yaml").read_bytes()
    r = await client.post("/api/connection", json={"mode": "usb"})
    assert r.status_code == 502
    assert (client.cfg / "channels.yaml").read_bytes() == before


async def test_bad_ip_is_not_saved(client, fake_t7):
    before = (client.cfg / "channels.yaml").read_bytes()
    r = await client.post("/api/connection", json={"mode": "ethernet", "ip": "t7.local"})
    assert r.status_code == 200
    saved = r.json()["default_saved"]
    assert saved["saved"] is False and "IPv4" in saved["error"]
    assert (client.cfg / "channels.yaml").read_bytes() == before


async def test_saved_default_falls_back_to_full_rewrite(client, fake_t7):
    """A device block the line edit cannot handle is still saved correctly."""
    path = client.cfg / "channels.yaml"
    data = yaml.safe_load(path.read_text(encoding="utf-8"))
    del data["device"]["connection"]  # default ethernet, no line to edit
    path.write_text(yaml.safe_dump(data, sort_keys=False), encoding="utf-8")
    from tbctl.config.loader import load_channels

    client.ctx.bundle.channels = load_channels(path)
    r = await client.post("/api/connection", json={"mode": "usb"})
    assert r.json()["default_saved"]["saved"] is True
    after = yaml.safe_load(path.read_text(encoding="utf-8"))
    assert after["device"].pop("connection") == "usb"
    assert after == data


async def test_channels_save_keeps_device_section(client):
    cfg = (await client.get("/api/config/channels")).json()["config"]
    device = dict(cfg["device"])
    cfg["channels"][0]["name"] = "PT-RENAMED"
    r = await client.post("/api/config/channels", json=cfg)
    assert r.status_code == 200, r.text
    assert _device(client.cfg) == device
