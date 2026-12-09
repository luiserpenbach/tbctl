# Pi / Linux server deployment guide (spec M7)

Target: fresh Raspberry Pi 5 → running `tbctl-node` in **under 30 minutes**.
The Pi lives in the test cabinet on the bench LAN; the operator laptop is a
pure browser client (`http://192.168.10.10:8000`).

**Linux server instead of a Pi:** everything below applies to any 64-bit
Debian/Ubuntu host on the bench LAN. Differences: install the LJM package
for the host's architecture (x86_64 instead of aarch64) in step 4, and skip
the Raspberry Pi OS imaging in step 1. Keep the node wired to the T7 —
heartbeat loss aborts an armed sequence after `HB_TIMEOUT_MS` (500 ms).

**Per-site configs:** keep one config directory per setup (e.g. the
Aldenhoven stand and the H2 lander) and point `--config-dir` (systemd unit,
`tbctl validate/probe/deploy-lua`) at the one in use.

## Network plan

| Host | IP |
|---|---|
| Pi (`tbctl-node`) | `192.168.10.10/24` |
| LabJack T7 | `192.168.10.20/24` (static, matches `configs/channels.yaml`) |
| Operator laptop | `192.168.10.0/24` DHCP or static |

No gateway required on the bench LAN. **No auth in v1 (D6) — this network
must be an isolated bench LAN, never a shared office network.**

**Optional Wi-Fi uplink** (updates, remote help, see "Remote help with Claude
Code" below): the Pi may join an internet Wi-Fi as a second interface. The
node only listens on `127.0.0.1` and its bench address (`--host` in
`deploy/tbctl-node.service`), so the dashboard and valve control stay on the
bench LAN. Leave the Ethernet connection without a gateway so internet
traffic goes out over Wi-Fi. If the node gets a different bench IP, change
the second `--host` to match.

## 1. OS (5 min)

Flash Raspberry Pi OS Lite (64-bit) with Raspberry Pi Imager; preconfigure
hostname `tbctl`, user `tbctl`, and SSH in the imager. Boot and SSH in.

## 2. Static IP (2 min)

```bash
sudo nmcli con mod "Wired connection 1" \
  ipv4.method manual ipv4.addresses 192.168.10.10/24
sudo nmcli con up "Wired connection 1"
```

## 3. T7 static IP (one-time, 3 min)

With the T7 connected: use Kipling (any machine) to set
ETHERNET_IP_DEFAULT=192.168.10.20, subnet 255.255.255.0, DHCP off. Verify:
`ping 192.168.10.20`.

## 4. LJM library (3 min)

Install LabJack LJM for aarch64 (from labjack.com → LJM software,
`labjack_ljm_software_..._aarch64.deb` or tarball):

```bash
sudo dpkg -i labjack_ljm_software_*_aarch64.deb   # or run the tarball installer
ls /usr/local/share/LabJack/LJM/ljm_constants.json   # sanity check
```

## 5. tbctl (5 min)

```bash
curl -LsSf https://astral.sh/uv/install.sh | sh && source ~/.bashrc
sudo git clone <repo-url> /opt/tbctl && sudo chown -R tbctl:tbctl /opt/tbctl
cd /opt/tbctl
uv venv --python 3.12 && uv sync --extra hw
uv run tbctl validate --config-dir configs      # must print "all configs valid"
```

Frontend: check out the `release` branch, which CI builds on every merge to
`main` (main plus the built `frontend/dist/`), so the Pi needs no Node.js:

```bash
sudo -u tbctl git -C /opt/tbctl fetch origin release
sudo -u tbctl git -C /opt/tbctl checkout -B release FETCH_HEAD
sudo install -m 755 /opt/tbctl/deploy/tbctl-update /usr/local/bin/tbctl-update
```

## 6. USB SSD data path (3 min)

```bash
lsblk                                   # identify the SSD, e.g. /dev/sda1
sudo mkfs.ext4 -L tbctl-data /dev/sda1  # first time only — ERASES THE DRIVE
sudo mkdir -p /data/tbctl
echo 'LABEL=tbctl-data /data/tbctl ext4 defaults,noatime,nofail 0 2' | sudo tee -a /etc/fstab
sudo systemctl daemon-reload && sudo mount -a
sudo mkdir -p /data/tbctl/runs /data/tbctl/logs
sudo chown -R tbctl:tbctl /data/tbctl
```

`nofail` keeps the Pi booting with the SSD absent; the node then fails at
run-start (not at boot), which is the desired failure mode.

## 7. Deploy the Lua interpreter + watchdog (2 min)

```bash
cd /opt/tbctl
uv run tbctl deploy-lua            # uploads lua/sequencer.lua, saves to flash,
                                   # verifies INTERP_VERSION, arms the hw watchdog
```

Re-run after every change to `lua/` or `shared/registers.yaml` (which also
requires bumping `interp_version` and re-running docs/timing-report.md).

## 8. systemd service (2 min)

```bash
sudo cp deploy/tbctl-node.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now tbctl-node
systemctl status tbctl-node
curl -s localhost:8000/api/status | python3 -m json.tool | head
```

Open `http://192.168.10.10:8000` from the laptop — dashboard should show
live data and a green T7 chip.

## 9. Firewall (recommended with a Wi-Fi uplink, 3 min)

The node itself never listens on Wi-Fi, but SSH (with password login) and
other system services do. `deploy/nftables-tbctl.nft` allows inbound traffic
only on the bench LAN and on Tailscale; on Wi-Fi only replies to the node's
own connections, DHCP, IPv6 basics and Tailscale's direct-connection port get
in. The bench LAN stays open as the fallback way in if Tailscale is down.
Check the interface names in the file first (`ip -br addr`).

Load it with an automatic rollback, test from a second shell over Tailscale
and from the bench LAN, then make it permanent:

```bash
sudo apt-get install -y nftables
sudo nft -c -f deploy/nftables-tbctl.nft          # syntax check
sudo systemd-run --on-active=300 --unit=fw-rollback nft delete table inet tbctl_fw
sudo nft -f deploy/nftables-tbctl.nft             # active, removed again in 5 min
# ... check: SSH via Tailscale, dashboard, T7 stream, internet ...
sudo systemctl stop fw-rollback.timer
sudo install -m 644 -o root -g root deploy/nftables-tbctl.nft /etc/nftables.conf
sudo systemctl enable --now nftables
```

Do not use the Debian default `/etc/nftables.conf`: its `flush ruleset`
also wipes Tailscale's rules. To switch the firewall off:
`sudo nft delete table inet tbctl_fw` (until reboot) or
`sudo systemctl disable nftables`.

Running on the ROCK 4C+ since 2026-12-07; verified that SSH and the other
listening ports are unreachable on the Wi-Fi address (IPv4 and IPv6) while
Tailscale, the dashboard, the T7 stream and internet access keep working.

## Remote help with Claude Code (optional)

To let Claude Code work on the node (logs, configs, `tbctl` commands,
fixes) from the Claude Code app:

```bash
# Wi-Fi uplink with internet, next to the wired bench LAN
sudo nmcli dev wifi connect "<ssid>" password "<password>"
ip -br addr        # eth0 192.168.10.10, wlan0 with its own address
ss -ltn | grep 8000   # expect 127.0.0.1:8000 and 192.168.10.10:8000 only

# Claude Code, run as the tbctl user from the repo
curl -fsSL https://claude.ai/install.sh | bash
cd /opt/tbctl && claude remote-control
```

The session then shows up in the Claude Code app. It follows the
hardware rules in `AGENTS.md` ("On the bench node"): it reads freely but
asks the operator before anything that changes the T7, the valves, the
running node or the network. Stop it (Ctrl-C) and take the Wi-Fi down
(`sudo nmcli radio wifi off`) before pressurised tests if your test
procedure wants the cabinet offline.

Alternative without internet on the Pi: run `claude remote-control` on the
mission control laptop and let it reach the Pi over SSH.

## Simulator / training mode (--sim parity)

The exact same install runs hardware-free:

```bash
sudo systemctl stop tbctl-node          # don't fight over the port
cd /opt/tbctl && uv run tbctl-node --sim --data-dir /tmp/tbctl-runs
```

Everything works identically — streaming, recording, sequence load/arm/
fire/abort (against the simulated Lua), manual valves — because the mock
implements the full device surface (§9). Use it for operator training and
for UI work away from the bench. For a permanent training setup, add
`--sim` to the systemd `ExecStart`.

## Updating

```bash
sudo tbctl-update            # or: sudo tbctl-update --check, to only look
```

`deploy/tbctl-update` does the whole update and stops with a plain message
when something is in the way:

1. It refuses unless the sequencer is IDLE and no recording is on.
2. It fetches the `release` branch (built by CI from `main`, with the
   frontend already built) and checks it out.
3. It syncs the Python packages, only if `uv.lock` changed.
4. It validates the live configs with the new code. If they are not valid it
   puts the old code back and does not restart.
5. It restarts `tbctl-node`, waits for the API and prints the running
   version. The same version is in `/api/status` (`version`) and next to the
   name in the top bar.

It never talks to the T7. If the Lua firmware or the registers changed it
says so; run `uv run tbctl deploy-lua` yourself when the bench is safe.

The installed copy in `/usr/local/bin` is owned by root on purpose (the
checkout belongs to `tbctl`, and the script runs as root). When the script
itself changes, the update says so and prints the install command.

### Live configs outside the checkout

The dashboard, P&ID, channel and sequence editors write into the config
directory. If that directory is inside `/opt/tbctl`, those edits are local
changes in the git checkout, and an update that touches the same file stops
at step 2. Keep the live configs on the data disk instead:

```bash
sudo systemctl stop tbctl-node
sudo -u tbctl cp -a /opt/tbctl/configs /data/tbctl/configs
sudo systemctl edit tbctl-node
```

In the editor, override the start command with the new directory:

```ini
[Service]
ExecStart=
ExecStart=/opt/tbctl/.venv/bin/tbctl-node     --config-dir /data/tbctl/configs     --data-dir /data/tbctl/runs     --log-dir /data/tbctl/logs     --host 127.0.0.1 --host 192.168.10.10 --port 8000
```

Then `sudo systemctl start tbctl-node`. `/data/tbctl` is already writable for
the service. Back this directory up with the runs: it is no longer in git.

## Troubleshooting

- **`/api/status` shows device disconnected**: `ping 192.168.10.20`; check
  LJM install (`python -c "from labjack import ljm"`), check no second host
  holds the T7 connection.
- **`deploy-lua` fails**: it prints the `LUA_DEBUG` buffer — script syntax
  problems appear there. Never edit `lua/sequencer.lua` directly; edit
  `lua/sequencer_main.lua` and run `uv run tbctl codegen`.
- **interp version mismatch at node start**: re-run `uv run tbctl deploy-lua`.
- **No space / slow writes during runs**: confirm runs land on the SSD
  (`df /data/tbctl`), not the SD card.
