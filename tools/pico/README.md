# PicoScope measurements on the bench node

Scripts for a PicoScope 3405D MSO plugged into the ROCK (USB 3 port), used
for the hardware acceptance in `TODO.md` §3. They run on the node with the
node's own venv (numpy, h5py, yaml) and talk to Pico's driver through
ctypes, so no extra Python packages are needed.

## Setup (once, as radxa)

```sh
sudo curl -fsSL -o /usr/share/keyrings/picotech.asc https://labs.picotech.com/Release.gpg.key
echo 'deb [signed-by=/usr/share/keyrings/picotech.asc] https://labs.picotech.com/picoscope7/debian/ picoscope main' \
  | sudo tee /etc/apt/sources.list.d/picoscope.list
sudo apt-get update && sudo apt-get install -y libps3000a
```

The package installs a udev rule that gives every user access to the scope.

## Scripts

Run from this directory: `/opt/tbctl/.venv/bin/python <script>`.

| Script | Node calls | What it does |
|---|---|---|
| `connect_test.py` | none | open the scope, print model/serial, one capture on A |
| `valve_timing.py` | control mode, LOAD/ARM/FIRE `bench_check`, RESET | edge timing of FIO0 (A) and DAC0 (B) against the sequence table; `--listen S` only waits for an edge (no node calls) |
| `siggen_test.py` | recording start/stop | AWG DC steps, sines and a square into AIN60, compared with the recording at the node's rate; `--no-record` drives only the AWG |
| `sine_rate.py RATE` | none on the service; starts a temp node on 127.0.0.1:8100 | sines 1-900 Hz into AIN60 recorded at RATE Hz. **Stop the service first**, start it again afterwards |

Every script that fires or records changes the live node: ask the operator
first (AGENTS.md). Valve power off, or the valve board unplugged.

## Wiring (CB37 boards on the Mux80)

- X2 passes the T7 DB37 through: FIO0-7, DAC0/1 and GND are where the CB37
  labels say. EIO/CIO are on the T7 DB15, not on the Mux80.
- X3 is the SEN-A input (AIN48-71) and the CB37 labels do **not** match:
  "AIN12" = AIN60 (`sen_a.v01`), "AIN10" = AIN58 (`sen_a.v02`),
  "FIO0..7" = AIN64..71, "DAC0/1" = AIN62/63.
- Probes on x1. AWG output: tip to the input, ground clip to GND.
