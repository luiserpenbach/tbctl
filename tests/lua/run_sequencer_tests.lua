-- Executes the REAL assembled lua/sequencer.lua under desktop Lua (sec 10.1),
-- with MB.*/LJ.* shimmed. The script's main loop calls LJ.CheckInterval once
-- per iteration; the shim yields to this driver, which resumes it with a
-- tick count — so tests control virtual time exactly.
--
-- Run from the repo root:  lua5.4 tests/lua/run_sequencer_tests.lua

dofile("tests/lua/bit_compat.lua")
local crcmod = dofile("lua/crc16.lua")

-- ---------------------------------------------------------------- constants
-- Compact header uses 1-char keys on U.A / U.K; flatten to C.ADDR_* names.
local AKEY = {
  q = "ADDR_CMD",
  a = "ADDR_ARM_CODE",
  h = "ADDR_HEARTBEAT",
  t = "ADDR_HB_TIMEOUT_MS",
  s = "ADDR_STATE",
  n = "ADDR_STEP_COUNT",
  c = "ADDR_CRC16",
  u = "ADDR_CUR_STEP",
  e = "ADDR_ERROR_CODE",
  v = "ADDR_INTERP_VERSION",
  m = "ADDR_ELAPSED_MS",
  f = "ADDR_FIFO_DATA",
  p = "ADDR_FIFO_ALLOCATE",
  b = "ADDR_FIFO_BYTES_IN",
  y = "ADDR_FIFO_EMPTY",
  d = "ADDR_DIO_STATE",
  i = "ADDR_DIO_INHIBIT",
  o = "ADDR_DIO_DIRECTION",
  g = "ADDR_DAC0",
  l = "ADDR_DAC1",
}
local KKEY = {
  v = "INTERP_VERSION",
  m = "ARM_MAGIC",
  h = "DEFAULT_HB_TIMEOUT_MS",
  g = "DEFAULT_IGNITER_GUARD_MS",
  k = "TICK_MS",
  s = "MAX_STEPS",
  p = "MIN_STEP_SPACING_MS",
  b = "STEP_BYTES",
  e = "HEADER_BYTES",
  r = "TRAILER_BYTES",
  a = "ALLOCATE_BYTES",
}
local C = {
  CMD_NOP = 0, CMD_LOAD = 1, CMD_ARM = 2, CMD_FIRE = 3, CMD_ABORT = 4, CMD_RESET = 5,
  ST_IDLE = 0, ST_LOADED = 1, ST_ARMED = 2, ST_RUNNING = 3, ST_DONE = 4,
  ST_ABORTING = 5, ST_ABORTED = 6, ST_FAULT = 7,
  ERR_NONE = 0, ERR_HB_TIMEOUT = 1, ERR_HOST_ABORT = 2, ERR_BAD_TABLE = 3,
  ERR_IGNITER_GUARD = 4, ERR_OVERRUN = 5,
}
local current = nil
for line in io.lines("lua/gen/registers_gen.lua") do
  local tname = string.match(line, "^U%.([AK]) = {")
  if tname then
    current = tname
  elseif current then
    if string.match(line, "^}") then
      current = nil
    else
      -- hex first: "m=0xA55A" also matches the decimal pattern (as "0")
      local hkey, hval = string.match(line, "^%s*([%w_]+)=0x(%x+)")
      local key, value = string.match(line, "^%s*([%w_]+)=(%-?%d+)")
      if hkey then
        local map = current == "A" and AKEY or KKEY
        C[map[hkey]] = tonumber(hval, 16)
      elseif key then
        local map = current == "A" and AKEY or KKEY
        C[map[key]] = tonumber(value)
      end
    end
  end
end
assert(C.ADDR_CMD and C.ADDR_STATE and C.ARM_MAGIC, "failed to parse generated header")

-- ------------------------------------------------------------------- shims
local regs = {}          -- addr -> value
local fifo = {}          -- queue of u16 words
local fifo_head = 1
local fifo_tail = 0
local dio_writes = {}    -- {tick, value} log of DIO_STATE writes
local dac_writes = {}    -- {tick, addr, value} log of DAC0/DAC1 writes
local now_tick = 0

local function fifo_bytes()
  return (fifo_tail - fifo_head + 1) * 2
end

MB = {
  R = function(addr, _typ)
    if addr == C.ADDR_FIFO_DATA then
      if fifo_head > fifo_tail then return 0 end
      local w = fifo[fifo_head]
      fifo_head = fifo_head + 1
      return w
    elseif addr == C.ADDR_FIFO_BYTES_IN then
      return fifo_bytes()
    end
    return regs[addr] or 0
  end,
  W = function(addr, _typ, val)
    regs[addr] = val
    if addr == C.ADDR_DIO_STATE then
      dio_writes[#dio_writes + 1] = { tick = now_tick, value = val }
    elseif addr == C.ADDR_DAC0 or addr == C.ADDR_DAC1 then
      dac_writes[#dac_writes + 1] = { tick = now_tick, addr = addr, value = val }
    end
  end,
}

LJ = {
  IntervalConfig = function() end,
  CheckInterval = function()
    return coroutine.yield()
  end,
}

-- ------------------------------------------------------------------ driver
local co = coroutine.create(function()
  dofile("lua/sequencer.lua")
end)

local function resume(...)
  local ok, err = coroutine.resume(co, ...)
  if not ok then
    io.stderr:write("sequencer crashed: " .. tostring(err) .. "\n")
    os.exit(2)
  end
end

resume() -- run startup; parks at the first CheckInterval

local function step(nticks)
  -- one loop iteration consumes one CheckInterval result of nticks ticks
  now_tick = now_tick + nticks
  resume(nticks)
end

local function setreg(addr, val) regs[addr] = val end
local function getreg(addr) return regs[addr] or 0 end

local function push_fifo_bytes(bytes)
  -- bytes: array of byte values; pack little-endian u16 words into fifo
  local i = 1
  while i <= #bytes do
    local lo = bytes[i] or 0
    local hi = bytes[i + 1] or 0
    fifo_tail = fifo_tail + 1
    fifo[fifo_tail] = lo + hi * 256
    i = i + 2
  end
end

local function cmd(c)
  setreg(C.ADDR_CMD, c)
  step(1)
end

-- LOAD is parsed in slices over several loop passes (state stays IDLE
-- meanwhile): issue the command, then step until the parse has finished.
local load_passes = 0
local function load_cmd()
  cmd(C.CMD_LOAD)
  load_passes = 1
  while getreg(C.ADDR_STATE) == C.ST_IDLE and load_passes < 1000 do
    step(1)
    load_passes = load_passes + 1
  end
end

local checks = 0
local function check(cond, msg)
  checks = checks + 1
  if not cond then
    io.stderr:write("FAIL: " .. msg .. "\n")
    os.exit(1)
  end
end

-- --------------------------------------------------------------- scenarios
check(getreg(C.ADDR_INTERP_VERSION) == C.INTERP_VERSION, "interp_version published")
check(getreg(C.ADDR_STATE) == C.ST_IDLE, "starts IDLE")

-- Build a minimal valid table: 2 steps, 0 abort, igniter_guard=0
-- Wire format (interp 2): header n u16, n_abort u16, inhibit u32, safe u32,
-- guard u16, mask u32; steps t u32 + word u32 (22-bit output word).
local function u16le(n)
  return { n % 256, math.floor(n / 256) % 256 }
end
local function u32le(n)
  return {
    n % 256,
    math.floor(n / 256) % 256,
    math.floor(n / 65536) % 256,
    math.floor(n / 16777216) % 256,
  }
end
local function concat(...)
  local out = {}
  for i = 1, select("#", ...) do
    local t = select(i, ...)
    for j = 1, #t do out[#out + 1] = t[j] end
  end
  return out
end

local inhibit, safe = 0x0000, 0x0000
local header = concat(
  u16le(2), u16le(0), u32le(inhibit), u32le(safe), u16le(0), u32le(0)
)
local steps = concat(
  concat(u32le(10), u32le(0x0001)),
  concat(u32le(20), u32le(0x0003))
)
local body = concat(header, steps)
local crc = crcmod.crc16(body, #body)
local table_bytes = concat(body, u16le(crc))

-- LOAD
push_fifo_bytes(table_bytes)
load_cmd()
check(getreg(C.ADDR_STATE) == C.ST_LOADED, "LOAD -> LOADED")
check(getreg(C.ADDR_CRC16) == crc, "CRC echoed")

-- ARM
setreg(C.ADDR_ARM_CODE, C.ARM_MAGIC)
setreg(C.ADDR_HB_TIMEOUT_MS, 1000)
setreg(C.ADDR_HEARTBEAT, 1)
cmd(C.CMD_ARM)
check(getreg(C.ADDR_STATE) == C.ST_ARMED, "ARM -> ARMED")

-- FIRE and advance through steps
cmd(C.CMD_FIRE)
check(getreg(C.ADDR_STATE) == C.ST_RUNNING, "FIRE -> RUNNING")
step(10)
check(#dio_writes >= 1 and dio_writes[#dio_writes].value == 0x0001, "step1 applied")
step(10)
check(dio_writes[#dio_writes].value == 0x0003, "step2 applied")
step(1)
check(getreg(C.ADDR_STATE) == C.ST_DONE, "DONE after last step")

-- RESET
cmd(C.CMD_RESET)
check(getreg(C.ADDR_STATE) == C.ST_IDLE, "RESET -> IDLE")

-- Bad CRC -> FAULT
fifo_head, fifo_tail = 1, 0
local bad = concat(body, u16le(crc ~ 1))
push_fifo_bytes(bad)
load_cmd()
check(getreg(C.ADDR_STATE) == C.ST_FAULT, "bad CRC -> FAULT")
check(getreg(C.ADDR_ERROR_CODE) == C.ERR_BAD_TABLE, "ERR_BAD_TABLE")
cmd(C.CMD_RESET)
check(getreg(C.ADDR_STATE) == C.ST_IDLE, "RESET from FAULT")

-- ---------------------------------------------------------------------------
-- Full safety matrix (restored §10.2 coverage against the dense sequencer)
-- ---------------------------------------------------------------------------
local SAFE = 0x0000

local function build_table(t)
  -- t = {steps={{t,w},...}, abort={{t,w},...}, inhibit, safe, guard, mask}
  local hdr = concat(
    u16le(#t.steps), u16le(#t.abort),
    u32le(t.inhibit or 0x3FFF80), u32le(t.safe or SAFE),
    u16le(t.guard or 0), u32le(t.mask or 0)
  )
  local rows = {}
  for _, s in ipairs(t.steps) do rows = concat(rows, u32le(s[1]), u32le(s[2])) end
  for _, s in ipairs(t.abort) do rows = concat(rows, u32le(s[1]), u32le(s[2])) end
  local payload = concat(hdr, rows)
  local c = crcmod.crc16(payload, #payload)
  return concat(payload, u16le(c)), c
end

local function load_table(t)
  fifo_head, fifo_tail = 1, 0
  local bytes, c = build_table(t)
  push_fifo_bytes(bytes)
  setreg(C.ADDR_FIFO_ALLOCATE, C.ALLOCATE_BYTES)
  load_cmd()
  return c
end

local function do_arm(hb_timeout)
  setreg(C.ADDR_HB_TIMEOUT_MS, hb_timeout or 500)
  setreg(C.ADDR_HEARTBEAT, 7)
  setreg(C.ADDR_ARM_CODE, C.ARM_MAGIC)
  cmd(C.CMD_ARM)
end

local function beat()
  setreg(C.ADDR_HEARTBEAT, (getreg(C.ADDR_HEARTBEAT) + 1) % 65536)
end

local STD = {
  steps = { { 0, 0x0001 }, { 50, 0x0003 }, { 100, SAFE } },
  abort = { { 0, SAFE }, { 20, SAFE } },
  guard = 2000, mask = 0x0040,
}

-- lazy FIFO: freed after LOAD drains it
load_table(STD)
check(getreg(C.ADDR_STATE) == C.ST_LOADED, "reload after fault ok")
check(getreg(C.ADDR_FIFO_ALLOCATE) == 0, "FIFO freed after LOAD (lazy alloc)")

-- wrong ARM_CODE rejected; FIRE without ARM rejected
setreg(C.ADDR_ARM_CODE, 0x1111)
cmd(C.CMD_ARM)
check(getreg(C.ADDR_STATE) == C.ST_LOADED, "wrong ARM_CODE rejected")
cmd(C.CMD_FIRE)
check(getreg(C.ADDR_STATE) == C.ST_LOADED, "FIRE without ARM rejected")

-- exact edge timing: tick-by-tick, step@50 lands exactly at t+50
do_arm(500)
check(getreg(C.ADDR_STATE) == C.ST_ARMED, "re-armed with magic")
check(dio_writes[#dio_writes].value == SAFE, "ARM applies safe word")
local scan_from = #dio_writes + 1 -- only look at writes from THIS run
cmd(C.CMD_FIRE)
local fire_tick = now_tick - 1 -- elapsed==1 happened on the FIRE tick
check(getreg(C.ADDR_STATE) == C.ST_RUNNING, "re-fired")
for i = 1, 110 do
  step(1)
  if i % 16 == 0 then beat() end
end
local edge50
for k = scan_from, #dio_writes do
  local w = dio_writes[k]
  if w.value == 0x0003 and not edge50 then edge50 = w.tick end
end
check(edge50 == fire_tick + 50,
  "step@50 applied exactly at t+50 ticks (got " .. tostring(edge50 and (edge50 - fire_tick)) .. ")")
check(getreg(C.ADDR_STATE) == C.ST_DONE, "timed run completes")
check(dio_writes[#dio_writes].value == SAFE, "ends at safe word")
cmd(C.CMD_RESET)

-- catch-up: one huge tick batch still applies every step in order
load_table(STD)
do_arm(500)
cmd(C.CMD_FIRE)
step(200)
check(getreg(C.ADDR_STATE) == C.ST_DONE, "catch-up batch reaches DONE")
check(dio_writes[#dio_writes].value == SAFE, "catch-up ends safe")
cmd(C.CMD_RESET)

-- host abort mid-run runs the abort table then holds safe word
load_table({
  steps = { { 0, 0x0001 }, { 5000, SAFE } },
  abort = { { 0, SAFE }, { 20, SAFE } },
  guard = 2000, mask = 0x0040,
})
do_arm(500)
cmd(C.CMD_FIRE)
step(20); beat()
check(getreg(C.ADDR_STATE) == C.ST_RUNNING, "long run in progress")
cmd(C.CMD_ABORT)
check(getreg(C.ADDR_STATE) == C.ST_ABORTING or getreg(C.ADDR_STATE) == C.ST_ABORTED, "host ABORT honored")
check(getreg(C.ADDR_ERROR_CODE) == C.ERR_HOST_ABORT, "ERR_HOST_ABORT")
step(30)
check(getreg(C.ADDR_STATE) == C.ST_ABORTED, "abort table done -> ABORTED")
check(dio_writes[#dio_writes].value == SAFE, "held at safe word after abort")
cmd(C.CMD_RESET)

-- heartbeat loss while RUNNING: 1 ms ticks (not a stall batch) -> HB abort
load_table({
  steps = { { 0, 0x0001 }, { 5000, SAFE } },
  abort = { { 0, SAFE }, { 20, SAFE } },
  guard = 2000, mask = 0x0040,
})
do_arm(500)
cmd(C.CMD_FIRE)
for i = 1, 4 do step(100); beat() end
check(getreg(C.ADDR_STATE) == C.ST_RUNNING, "alive with heartbeats")
for i = 1, 600 do step(1) end -- silence > 500 ms
check(getreg(C.ADDR_ERROR_CODE) == C.ERR_HB_TIMEOUT, "hb loss -> ERR_HB_TIMEOUT")
step(100)
check(getreg(C.ADDR_STATE) == C.ST_ABORTED, "hb loss ends ABORTED")
cmd(C.CMD_RESET)

-- heartbeat loss while ARMED
load_table(STD)
do_arm(500)
check(getreg(C.ADDR_STATE) == C.ST_ARMED, "armed for hb test")
for i = 1, 700 do step(1) end
check(getreg(C.ADDR_STATE) == C.ST_ABORTED, "armed hb loss -> ABORTED")
check(getreg(C.ADDR_ERROR_CODE) == C.ERR_HB_TIMEOUT, "armed hb loss error code")
cmd(C.CMD_RESET)

-- igniter guard: bit 6 held high past guard -> forced low + abort
load_table({
  steps = { { 0, 0x0040 }, { 5000, SAFE } },
  abort = { { 0, SAFE } },
  guard = 100, mask = 0x0040,
})
do_arm(500)
cmd(C.CMD_FIRE)
for i = 1, 50 do step(1) end
beat()
check(getreg(C.ADDR_STATE) == C.ST_RUNNING, "igniter on, pre-guard still running")
for i = 1, 60 do step(1) end
check(getreg(C.ADDR_ERROR_CODE) == C.ERR_IGNITER_GUARD, "guard trip -> ERR_IGNITER_GUARD")
local forced_low = false
for _, w in ipairs(dio_writes) do
  if w.tick > fire_tick and w.value % 128 < 64 then forced_low = true end
end
check(forced_low, "igniter bit forced low on trip")
step(10)
check(getreg(C.ADDR_STATE) == C.ST_ABORTED, "igniter guard ends ABORTED")
cmd(C.CMD_RESET)

-- abort while ARMED goes straight to safe/ABORTED
load_table(STD)
do_arm(500)
cmd(C.CMD_ABORT)
check(getreg(C.ADDR_STATE) == C.ST_ABORTED, "abort while armed -> ABORTED")
check(dio_writes[#dio_writes].value == SAFE, "armed abort applies safe word")
cmd(C.CMD_RESET)

-- truncated upload -> FAULT
fifo_head, fifo_tail = 1, 0
local tb = build_table(STD)
table.remove(tb) -- drop final byte
push_fifo_bytes(tb)
load_cmd()
check(getreg(C.ADDR_STATE) == C.ST_FAULT, "truncated upload -> FAULT")
check(getreg(C.ADDR_ERROR_CODE) == C.ERR_BAD_TABLE, "truncated error code")
cmd(C.CMD_RESET)

-- full §5 capacity: MAX_STEPS main + abort steps must LOAD and run (the old
-- byte-buffer parse OOMed the real T7 at 100 steps; streaming parse must not)
local NMAX = C.MAX_STEPS
local big_steps, big_abort = {}, {}
for i = 1, NMAX do big_steps[i] = { (i - 1) * 2, (i % 2 == 0) and SAFE or 0x0001 } end
for i = 1, NMAX do big_abort[i] = { (i - 1) * 2, SAFE } end
big_steps[NMAX] = { (NMAX - 1) * 2, SAFE } -- end safe
load_table({ steps = big_steps, abort = big_abort, guard = 2000, mask = 0x0040 })
check(getreg(C.ADDR_STATE) == C.ST_LOADED, "max-size step table LOADs (streaming parse)")
check(getreg(C.ADDR_STEP_COUNT) == NMAX * 256 + NMAX, "full-capacity step count")
-- sliced parse: 2 steps per loop pass, so the 2x126-step table spans ~127
-- passes (the T7 serves the stream in between); not one blocking call
check(load_passes >= NMAX and load_passes <= NMAX + 5,
  "max-size LOAD parsed in slices (" .. load_passes .. " passes)")
check(#build_table({ steps = big_steps, abort = big_abort }) <= C.ALLOCATE_BYTES,
  "max-size table fits the FIFO allocation")
do_arm(500)
cmd(C.CMD_FIRE)
for i = 1, 30 do step(10); beat() end
check(getreg(C.ADDR_STATE) == C.ST_DONE, "full-capacity table runs to DONE")
check(dio_writes[#dio_writes].value == SAFE, "full-capacity table ends safe")
cmd(C.CMD_RESET)

-- ---------------------------------------------------------------------------
-- interp 2: CIO (bits 16-19) and DAC0/DAC1 (bits 20/21) outputs
-- ---------------------------------------------------------------------------
-- controlled: FIO0, CIO1 (bit 17), DAC0 (bit 20), DAC1 (bit 21)
local CTRL = 0x000001 + 0x020000 + 0x100000 + 0x200000
local INH = 0x3FFFFF - CTRL
local DSAFE = 0x200000 -- DAC1 sits at 5 V when safe (e.g. a fail-open valve)
local dac_from = #dac_writes + 1
local dio_from = #dio_writes + 1
load_table({
  steps = { { 0, DSAFE + 0x020001 }, { 10, DSAFE + 0x100000 }, { 20, DSAFE } },
  abort = { { 0, DSAFE } },
  inhibit = INH, safe = DSAFE,
})
check(getreg(C.ADDR_STATE) == C.ST_LOADED, "CIO/DAC table LOADs")
check(getreg(C.ADDR_DIO_INHIBIT) == (INH % 1048576) + 7340032,
  "DIO_INHIBIT = DIO part of inhibit + MIO always inhibited")
check(getreg(C.ADDR_DIO_DIRECTION) == 0x020001, "only controlled DIO lines become outputs")
do_arm(500)
cmd(C.CMD_FIRE)
for i = 1, 30 do step(1) end
beat()
check(getreg(C.ADDR_STATE) == C.ST_DONE, "CIO/DAC run completes")
local function dac_at(addr)
  local seen = {}
  for k = dac_from, #dac_writes do
    if dac_writes[k].addr == addr then seen[#seen + 1] = dac_writes[k].value end
  end
  return seen
end
local d0, d1 = dac_at(C.ADDR_DAC0), dac_at(C.ADDR_DAC1)
check(#d0 >= 3 and d0[#d0] == 0, "DAC0 written and ends at 0 V")
local d0_on = false
for _, v in ipairs(d0) do if v == 5 then d0_on = true end end
check(d0_on, "DAC0 switched to 5 V by bit 20")
check(#d1 >= 1 and d1[#d1] == 5, "DAC1 held at 5 V (safe word bit 21)")
local cio_seen, mio_leak = false, false
for k = dio_from, #dio_writes do
  local v = dio_writes[k].value
  if v == 0x020001 then cio_seen = true end
  if v >= 1048576 then mio_leak = true end
end
check(cio_seen, "CIO1 (bit 17) written via DIO_STATE")
check(not mio_leak, "DAC bits never reach DIO_STATE (MIO untouched)")
cmd(C.CMD_RESET)

-- DACs not controlled (inhibited) -> never written
dac_from = #dac_writes + 1
load_table(STD)
do_arm(500)
cmd(C.CMD_FIRE)
step(200)
check(#dac_writes == dac_from - 1, "inhibited DACs are never written")
cmd(C.CMD_RESET)

-- word above 22 bits -> FAULT
load_table({ steps = { { 0, 0x400000 } }, abort = { { 0, SAFE } } })
check(getreg(C.ADDR_STATE) == C.ST_FAULT, "word >= 2^22 rejected -> FAULT")
cmd(C.CMD_RESET)

-- igniter on a DAC line: guard forces only that bit off
load_table({
  steps = { { 0, 0x100000 }, { 5000, SAFE } },
  abort = { { 0, SAFE } },
  inhibit = 0x3FFFFF - 0x100000, guard = 50, mask = 0x100000,
})
dac_from = #dac_writes + 1
do_arm(500)
cmd(C.CMD_FIRE)
for i = 1, 80 do step(1) end
check(getreg(C.ADDR_ERROR_CODE) == C.ERR_IGNITER_GUARD, "DAC igniter guard trips")
local d0g = dac_at(C.ADDR_DAC0)
check(d0g[#d0g] == 0, "DAC igniter forced to 0 V")
cmd(C.CMD_RESET)

print(string.format("lua sequencer: %d/%d checks OK (real sequencer.lua executed)", checks, checks))
