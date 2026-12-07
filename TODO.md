# Before the next hardware test (LabJack T7 + Raspberry Pi / Linux server)

What has to happen before tbctl drives real hardware for Hopper: the H2
lander and the Aldenhoven test bench. Everything that can be checked
without hardware is already covered in `--sim`. The items below need
decisions, real configuration or the bench itself. Work top to bottom:
each section assumes the ones above it are done.

## 0. Decisions (blocking)

- [ ] **Lander scope.** tbctl assumes a wired bench LAN. If the host
      heartbeat stops for 500 ms (`HB_TIMEOUT_MS`), the T7 runs the abort
      table, so every valve goes to its fail-safe state and the engine shuts
      down. That is right for a captive or tethered test. It is not a flight
      abort. Decide whether lander tests stay captive/tethered with the T7
      on the ground (umbilical), or whether the T7 flies (then you need an
      onboard host, a telemetry link, and an abort strategy for link loss).
      "Mission control" for free flight is a separate design task.
- [ ] One T7 shared between the Aldenhoven stand and the lander, or one each?
      Either way, keep **one config directory per setup** and pass it with
      `--config-dir`.
- [ ] Node host: Raspberry Pi 5 in the cabinet, or a Linux server on the
      bench LAN (`docs/deployment.md` covers both).
- [ ] Output budget: at most 22 sequencer outputs: FIO0-7, EIO0-7, CIO0-3
      (DIO lines) and DAC0/DAC1 as 0 V / 5 V switching outputs (interp_version
      2). DAC outputs are not recorded in the stream (the T7 cannot stream
      DAC values back); keep valves whose edges matter for analysis on DIO.
      EIO0 floats high for ~2.5 ms at power-up: avoid it for valves.
      Count the valves and igniters, and decide the igniter type (spark
      exciter, glow plug, torch) and its maximum on-time (`max_on_ms`).
- [ ] Input budget: the T7 has 14 native AINs (more with a Mux80). Decide
      which channels need 1 kHz (chamber PT for combustion stability?). All
      fast channels share one stream rate, and every input is in that
      stream. Measured on the bench T7 (2026-10-23): each ±0.1 V input
      (thermocouples, load cells) needs long settling; with three of them the
      scan list only streams at 100 Hz, and 200-1000 Hz fail at start with
      `STREAM_SCAN_OVERLAP`. Without them 1 kHz works. So a 1 kHz channel
      needs few or no ±0.1 V inputs in the same stream, a tested
      `STREAM_SETTLING_US`, or a second T7.

## 1. Replace the example configs

The files in `configs/` are a generic biprop example that keeps the simulator
and tests running. None of them describes Hopper hardware.

- [ ] `channels.yaml` for each site: tags (`quantity.location`), `name` =
      P&ID ID (the channel name in hopper-test-lab; keep it identical to the
      names used in hopper templates and formulas), units, `hw` pins, AIN
      `range`, calibration from the sensor certificates, rate groups.
- [ ] For every valve, set `fail_safe` and `open_state` from the driver-board
      wiring (NO/NC, energise-to-open). Get these wrong and the valve's
      "safe" state is wrong. `configs-hopper` still assumes NC for all 20
      VLV-21 valves (decided 2026-12-04 to settle this at stand integration),
      and the DAC mapping (VALVE-01/06 per the VLV-21 table, the doc text
      says 11/12) is unconfirmed: until then test unpressurised only, and
      afterwards re-run §3 Test 4 and a node start with the final config.
- [ ] `device.ip`, `connection`, `watchdog_timeout_s`; keep
      `record_outputs: true` unless §3 shows a problem.
- [ ] Sequences: the real cold-flow, igniter and hot-fire procedures, each
      with `test_type`, preconditions (N2 and tank pressures, H2 detector
      signal if one is wired), redlines, and an abort table reviewed by the
      propulsion lead. Delete `hotfire_v1` / `coldflow_v1` / `igniter_v1` once
      they are replaced; keep `timing_test` for §3.
- [ ] `review.yaml` rules, `checklists/pre_fire.yaml` (Hopper/Aldenhoven test
      procedure, H2 items), `dashboards/`, and a P&ID with the real feed-system
      SVG (`pid/`).
- [ ] Set every input's `range` (±10 / 1 / 0.1 / 0.01 V) and, for
      differential wiring, `negative_ch`. Load cells and thermocouples need
      ±0.1 V and differential to have usable resolution. Thermocouples
      default to ±0.1 V single-ended. Both settings are written to the T7
      before each stream start.
- [ ] `uv run tbctl validate --config-dir <dir>` passes, and every sequence's
      compile report has been reviewed (the sequence editor shows it).
- [ ] Dry-run the real config in the simulator (`tbctl-node --sim
      --config-dir <dir>`): load, arm, fire and abort every sequence, trip
      each redline with `POST /api/sim/set`, and train operators on it.

## 2. Host setup

- [ ] Install per `docs/deployment.md`: static IPs, LJM for the host
      architecture, `uv sync --extra hw`, data on the USB SSD (not the SD
      card), frontend build, systemd unit pointing at the right config dir.
- [ ] Isolated bench LAN only: the node has **no authentication** (D6).
- [ ] Time sync (chrony/NTP) on the node. Run timestamps are host
      wall-clock, and hopper-test-lab uses them as the test date and to line
      runs up with cameras.
- [ ] `uv run tbctl probe` (connectivity, firmware, serial), then
      `uv run tbctl deploy-lua` (flash + watchdog). The node must report
      `interp_version 2` at start.

## 3. Hardware acceptance (§10.3) — the last report says "re-run required"

`docs/timing-report.md` (2026-08-02, previous bench, USB proxy, no logic
analyser) did not sign off. Re-run `tools/run_timing_report.py` on the
Hopper T7, with a logic analyser on the outputs:

**USB bench checkout 2026-10-22** (T7 470011571, fw 1.0332, bus-powered,
valve power off, 50 Hz stream, Windows laptop; branch `fix/hw-checkout-usb`):

- Stream + dashboard 5 min: no `stream backlog`, no sample loss. At 50 Hz
  `scans_per_read` rounds to 1, so it is 50 reads/s, not 40.
- Test 2 abort latency **with the stream running**, via the node API: CMD
  write 15-55 ms before the fix (abort waited on the USB lock behind a
  blocking `eStreamRead`), **4-7 ms after** (non-blocking reads). Abort seen
  in STATE within 8-12 ms including a ~4 ms register peek. No logic analyser.
- USB pull ~5 s while recording: the stream now restarts on its own, logs
  `stream restarted after 9.1 s`, records a `stream_restart` event and a
  9.1 s gap at the right wall-clock time, and re-applies AIN range /
  negative_ch (before the fix: no gap, samples stamped 9.35 s early, ±10 V).
- **Test 5 (power cycle) failed twice, now fixed:** after the pull,
  `LUA_RUN_DEFAULT=1` but `LUA_SOURCE_SIZE=0` and `interp_version` 0, even
  right after a `tbctl deploy-lua` that reported the flash save OK. Cause:
  `deploy_script` wrote `LUA_SAVE_TO_FLASH` after `LUA_RUN`, but the save
  copies the *loaded source buffer*, which the compile consumes. Flash held a
  4-byte script (`LUA_LOAD_SAVED` → `LUA_SOURCE_SIZE`). The deploy now saves
  with the script stopped right after the upload (Kipling's order), loads the
  flash copy back, checks its size (fw 1.0332 reads back payload + 8) and
  runs that copy. Verified: deploy, ~5 s USB pull, `tbctl probe` →
  `interp_version 1`. The node still logs `lua_not_running` if it recurs.
  Power-cycle while ARMED with outputs on a logic analyser is still open (below).
- Thermocouples: the cold junction is now the streamed AIN14 sensor
  (`TEMPERATURE_DEVICE_K` is refused while streaming, so CJC was stuck at
  25 °C); it matches `TEMPERATURE_DEVICE_K` within 0.001 K. Open/saturated
  TC inputs read NaN instead of ±1e12 °C.

**Ethernet bench run 2026-12-04** (T7 470045151, fw 1.0332, interp_version 2,
node host ROCK 4C+ over Ethernet, valve power off, `tools/run_timing_report.py
--connection ethernet`, DIO_STATE poll ~1.4 ms, no logic analyser):

- Test 1: the full 100-step pattern runs to DONE (the old OOM is gone); 98-99
  edges, all within ±0.8 ms of nominal. Found and fixed a real bug: LOAD
  blocks the Lua loop ~0.6 s and the interval backlog was then paid out
  after FIRE, so a FIRE within ~1 s of LOAD ran the first ~0.5 s of the
  sequence at double speed (DONE at 3475 ms instead of 3989 ms). Lua now
  restarts the interval after LOAD and at FIRE; re-measured FIRE right after
  LOAD: DONE at 3985 ms, edges within ±0.8 ms. Deployed to flash.
- Test 2: abort 4.7 ms; igniter guard trips (IGNITER_GUARD). On-time not
  resolvable by polling.
- Test 3: heartbeat stop 396/397/397 ms (≤ 502). Real T7 Ethernet cable pull
  while RUNNING: ABORTED / HB_TIMEOUT, output back to safe (latency not
  measurable from the host).
- Test 4: all 20 configs-hopper outputs (FIO/EIO/CIO + DAC0/DAC1) driven
  non-safe (0x3FFCFF), Lua killed → 0x000000 after the watchdog. PASS.
- Test 5 (2026-12-04, T7 on its own USB supply): `bench_check` loaded and
  ARMED via the node, T7 power pulled ~5 s. sequencer.lua came back from flash
  in IDLE (not ARMED), the node reconnected (6.9 s gap) and restored the
  fail-safe outputs by itself (`T7 outputs were reset … restoring`); no
  output reads open. Boot glitches on the outputs need a logic analyser.
- **New finding:** LOAD stalls the data stream. The ~0.6 s Lua table parse
  starves the T7 so `eStreamRead` fails (LJME_NO_RESPONSE_BYTES_RECEIVED) and
  the node restarts the stream: a 4.6 s data gap at every LOAD (seen on
  Ethernet). Harmless before ARM, but it hides the pre-fire data and resets
  the stream. Tried parsing the table in slices across loop passes
  (58c4f5e): the larger script left too little T7 heap and the node's
  stream start failed (STREAM_NEED_AT_LEAST_ONE_CHN), so it was reverted.
  Next idea, host side: pause the stream around LOAD (a short, logged gap
  instead of a ~5 s failure + restart).
- **Heap limit:** a 2036 B FIFO request (2x126 steps) failed with
  SYSTEM_MEMORY_BEREFT, 1800 B worked. max_steps is now 100 per table
  (1620 B) and the node allocates only the table's size. A full 100+100
  table loads in 1.1 s.
- Still open: the soak, a logic analyser for the official sign-off.

**PicoScope 3405D MSO on the ROCK, 2026-12-07** (`tools/pico/`, Pico's arm64
`libps3000a` from labs.picotech.com, valve board unplugged, CB37 on Mux80 X2/X3):

- Edge timing, scope on the pins: `bench_check` fired 10x, probe A on FIO0
  (v07), B on DAC0 (v06). All 40 edges within **1.46 ms** of nominal (limit
  3 ms); v06 pulse 399.9-400.1 ms. Only the first edge after FIRE comes
  ~1.0-1.4 ms after the tick grid, all later steps sit on it within
  +-0.1 ms. Levels: FIO high 3.38-3.46 V, DAC0 high 5.07-5.15 V. This is
  `bench_check` (4 edges), not yet the 100-step `timing_test`.
- Analog path: AWG sine 2 Vpp into AIN60 (`sen_a.v01`, CB37 "AIN12" on X3),
  temp node at **2000 Hz** (service stopped): 1-900 Hz measured within
  +-75 ppm, amplitude -0.12 to -0.22 % (AWG spec ~1 %), offset -6 mV,
  residual < 1 mV rms at 100 Hz, no amplitude loss up to 900 Hz, no stream
  errors. DC +-1.5 V read back within 5 mV at 100 Hz.
- Stream rate on the ROCK (all 42 AIN + DIO word, recording + one WS client):
  200-2400 Hz sustained with no gaps, node CPU 59-79 % of one core; the T7
  refuses 3000 Hz (`STREAM_SCAN_RATE_INVALID`). The host is not the limit.
- Still open with the scope: Mux80 crosstalk at high rates (needs the
  neighbour input grounded, e.g. CB37 "AIN10" on X3 -> GND), the 100-step
  `timing_test`, abort latency with a marker line, boot glitches (Test 5).

- [ ] Test 1, step timing: the full 100-step `timing_test`, every edge within
      3 ms. It **FAILED** last time (Lua out of memory, only 8/100 steps ran).
      The streaming LOAD parse that fixes this has not run on hardware yet,
      so also check that a full 126 + 126 step table loads (interp_version 2:
      8-byte steps, 22-bit output word).
- [ ] Test 2: abort latency, and the **igniter guard** trip (it was not
      measured last time).
- [ ] Test 3: heartbeat-loss abort with a real Ethernet pull (last time it
      was a USB proxy), ≤ 502 ms.
- [ ] Test 4: Lua killed → hardware watchdog puts the outputs at safe_word.
      It **FAILED** last time; the startup-delay fix is unconfirmed. Since
      interp_version 2 also check CIO0-3 and the DAC0/DAC1 valve outputs
      (`WATCHDOG_DAC*_DEFAULT`).
- [ ] Test 5: power-cycle while ARMED (never run). Outputs must be fail-safe
      at boot, and `sequencer.lua` must autostart to IDLE (autostart after a
      USB pull verified 2026-10-22, not while ARMED).
- [ ] §10.4 soak: 8 h with zero sample loss (`tbctl soak`). It never finished.
- [ ] **New since then:** valve/igniter states are now streamed
      (`FIO_EIO_STATE`, plus `CIO_STATE` when a CIO line is used; DAC
      outputs cannot be streamed and are not recorded). Check that LJM accepts it in
      stream mode, and that there is no `SYSTEM_MEMORY_BEREFT` with the full
      channel count, Lua and the FIFO loaded together. Check the recorded
      0/1 edges against the logic analyser (expect within one scan period).
      If it fails, set `record_outputs: false` and open an issue. Analysis
      then loses ignition-delay timing.
- [ ] **Also new:** the node now reads the stream in ~25 ms blocks (40 reads/s,
      was 100 ms) and sends display frames at 25 Hz (was 10 Hz), for lower
      display latency. During the soak, with the UI open on the Pi, check
      for `stream backlog` warnings in the node log and skipped scans. If there are, raise the block size via `STREAM_READS_HZ` in
      `services/acquisition.py`.
- [ ] **Stream restart and USB locking:** while streaming and recording,
      pull the T7 cable for ~5 s and plug it back in. Expect: a
      `stream restarted` warning in the node log, a `stream_restart` event
      with the gap in the run, data resuming at the right wall time. On USB,
      device calls are serialised behind the stream read; on Ethernet they
      are not. Run Test 2 (abort latency) with the stream running on the
      connection you will fire with. USB done 2026-10-22 (bench checkout
      above), re-run after merging main's restart change: abort CMD 4.8 ms
      median, USB pull -> one 12.1 s gap (back-off), `stream_restart`
      event, AIN range restored, sequencer.lua back from flash.
      Ethernet abort latency done 2026-10-27 (T7 at 192.168.10.20 static
      per docs/deployment.md §3, laptop on the same /24, 100 Mbps; stream
      at 100 Hz with an averaged TC; 10 trials via the node API, no logic
      analyser): CMD write 6.5 ms median, 4.9-9.3 ms except the first
      trial (20.8 ms); ABORTING seen 12.4 ms median incl. a ~4 ms register
      peek (USB: 4.8 / 8.8 ms). Still open on Ethernet: the cable-pull
      stream restart (and Test 3, heartbeat-loss abort).
- [ ] **LOAD stream gap (host side), later:** every LOAD costs a ~5 s data gap
      (see the 2026-12-04 run above). Until fixed, operators LOAD the
      sequence *before* starting the recording (decided 2026-12-04). Fix: the
      node pauses the stream around LOAD and restarts it right after (a
      short, logged `stream_paused` gap instead of a timeout + restart), in
      `services/sequencer.py` / `services/acquisition.py`. Verify on the T7:
      LOAD with the stream running, no `stream restarted` warning, gap < 1.5 s.
- [ ] Fill in the sign-off table.

## 4. Sensor and actuator checkout

- [ ] Range and differential settings took effect: after the node starts,
      read `AIN#_RANGE` / `AIN#_NEGATIVE_CH` back with Kipling. Check that a
      differential pair reads the bridge or thermocouple signal, not
      half-scale noise. The Mux80 pairing rule (AINn/AIN(n+8)) comes from
      the LabJack docs, so confirm it on the real board.
- [ ] Every input: zero and span against a reference, calibration
      coefficients, sign, plausible noise; thermocouples against a reference
      (cold-junction compensation uses the T7 temperature); Mux80 channels.
- [ ] Every valve, driven from the UI: physical state = UI state = recorded
      0/1 channel. Check the fail-safe state on loss of power and on abort,
      and that the vents fail open.
- [ ] Igniter: it fires, and the guard cuts it at `max_on_ms`.
- [ ] Hardwired E-stop (outside software) cuts the valve power.
- [ ] Redlines and preconditions on real signals (raise a pressure safely, or
      lower the limit for the check).

## 5. First runs

- [ ] Inert cold flow (N2/water) with the full recording → export → analysis
      chain before any propellant.
- [ ] Igniter tests, then hot fires, each with its checklist.

## 6. Data path to hopper-test-lab

- [ ] Export the first inert run (`htl⬇` / `map⬇`, or `tbctl export-hopper`)
      and import it into hopper-test-lab. Create the channel map from the
      JSON, then one test template per test type that references the map.
      Check the detected phases, the ignition delay and the formulas
      (`docs/hopper-test-lab.md`).
- [ ] Decide where run files are archived (the node SSD is not a backup):
      sync `/data/tbctl/runs` to a server or NAS after each test day.

## 7. hopper-test-lab side (not blocking)

- [ ] "Send to hopper-test-lab" straight from the node into the shared
      Imports. This needs token auth on hopper's API (today it is the shared
      password cookie) and the Vercel Blob upload flow.
- [ ] A `force` channel class (load cells currently show under "Other").
- [ ] Use tbctl events (FIRE, abort, notes) as phase hints and plot markers.

## Notes

- Old run files (schema 1, before this change) have no valve columns and
  no channel names. They still export, but hopper then times ignition from
  the pre-run end, not from a valve edge.
- The on-device Lua (`lua/`) is byte-identical to the previous version. Its
  comments still say "spark" for error code 4, which is now `IGNITER_GUARD`
  on the host. The code is untouched, so `interp_version` stays 1.
- The GitHub repository is still called `spark-studio`. Rename it if you
  want; nothing in the code depends on the name.
