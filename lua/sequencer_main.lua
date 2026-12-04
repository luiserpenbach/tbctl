-- Dense T7 sequencer (spec sec 6). Enums inlined. U = single upvalue.
-- CMD 0nop 1load 2arm 3fire 4abort 5reset
-- ST 0idle 1loaded 2armed 3run 4done 5aborting 6aborted 7fault
-- ERR 0none 1hb 2host 3bad 4spark 5overrun
-- Output word (22 bit, interp 2): bits 0-19 = DIO0-19 (FIO/EIO/CIO) via one
-- masked DIO_STATE write; bit 20 = DAC0, bit 21 = DAC1 as 0/5 V outputs.
-- MIO (DIO20-22, Mux80 address) is always inhibited. Words < 2^22 stay
-- float32-exact; masks are built by subtraction, not bnot.
U.f,U.a,U.s,U.n=math.floor,bit.band,bit.rshift,bit.bnot
U.R,U.W,U.z,U.Z=MB.R,MB.W,0,1
U.S,U.E,U.N,U.M=0,0,0,0
U.T,U.V,U.X,U.Y={},{},{},{}
U.I,U.w,U.G,U.g,U.C=4194303,0,0,0,0
U.t,U.i,U.o,U.h,U.j,U.H,U.p=0,0,0,0,0,U.K.h,0
U.c_=0
function U.P()
U.W(U.A.s,U.z,U.S)U.W(U.A.e,U.z,U.E)U.W(U.A.n,U.z,U.N*256+U.M)
U.W(U.A.c,U.z,U.C)U.W(U.A.u,U.z,U.i)U.W(U.A.m,U.Z,U.t)
end
function U.A_(v) U.p=v U.W(U.A.d,U.Z,U.a(v,1048575))
if U.a(U.I,1048576)==0 then U.W(U.A.g,3,(U.a(v,1048576)~=0)and 5 or 0) end
if U.a(U.I,2097152)==0 then U.W(U.A.l,3,(U.a(v,2097152)~=0)and 5 or 0) end
end
-- CRC-16/CCITT-FALSE, one byte into running U.c_ (table-free, load-time only)
function U.cb(b)
local c=bit.bxor(U.c_,b*256)
for i=1,8 do if U.a(c,32768)~=0 then c=U.a(bit.bxor(c*2,4129),65535) else c=U.a(c*2,65535) end end
U.c_=c
end
-- pop one FIFO word, feeding both bytes (LE order) into the running CRC
function U.rw()
local v=U.R(U.A.f,U.z)
U.cb(U.a(v,255))U.cb(U.s(v,8))
return v
end
-- pop a u32 field (two words, low first); values < 2^22 are float32-exact
function U.r2()
local l=U.rw()
return l+U.rw()*65536
end
-- LOAD is parsed in slices (U.Lc, U.Kq steps per main-loop pass) instead of
-- in one go: the whole-table parse (~1000 FIFO reads + CRC, ~0.6 s) starved
-- the T7 so the host's stream read timed out and every LOAD cost a ~5 s data
-- gap (bench T7 over Ethernet, 2026-12-04). State stays IDLE while U.Ls is
-- set; commands wait in CMD until the parse is done.
U.Kq=2
function U.L()
-- Streaming word-parse: the sec-5 wire format is u16-aligned throughout, so
-- no byte buffer is needed. A 1548-entry Lua byte table OOMed the T7 heap
-- with a 100-step table; this reads the FIFO word-by-word with an
-- incremental CRC instead. Host allocates FIFO before upload; freed below.
local nw=U.f(U.R(U.A.b,U.Z)/2)
-- words: header 9, step 4, crc 1
local ok=(nw>=10 and nw<=10+2*U.K.s*4)
U.c_=0xFFFF
if ok then
U.ns_=U.rw()U.na_=U.rw()U.ih_=U.r2()U.sf_=U.r2()U.gd_=U.rw()U.mk_=U.r2()
if U.ns_>U.K.s or U.na_>U.K.s or(U.gd_~=0 and U.mk_==0)or nw~=10+(U.ns_+U.na_)*4 then ok=false end
if U.ih_>4194303 or U.sf_>4194303 or U.mk_>4194303 then ok=false end
end
if not ok then U.Lf(false) return end
U.Ls,U.Lk,U.Lv=1,1,-1
end
-- one slice: up to U.Kq steps (main table first, then abort table)
function U.Lc()
for q=1,U.Kq do
local k=U.Lk
if k>U.ns_+U.na_ then
U.Lf(U.c_==U.R(U.A.f,U.z)) return
end
if k==U.ns_+1 then U.Lv=-1 end
local t=U.r2()local v=U.r2()
if t<U.Lv or t>3600000 or v>4194303 then U.Lf(false) return end
U.Lv=t
if k<=U.ns_ then U.T[k]=t U.V[k]=v else U.X[k-U.ns_]=t U.Y[k-U.ns_]=v end
U.Lk=k+1
end
end
-- finish a LOAD: free the FIFO, publish LOADED or FAULT
function U.Lf(ok)
U.Ls=nil
if ok then U.C=U.c_ end
-- drain residue (bad tables / early exit) and free the FIFO for the stream
for i=1,U.f(U.R(U.A.b,U.Z)/2) do U.R(U.A.f,U.z) end
U.W(U.A.p,U.Z,0)
if ok then
U.N,U.M,U.I,U.w,U.G,U.g=U.ns_,U.na_,U.ih_,U.sf_,U.gd_,U.mk_ U.i,U.t=0,0
-- DIO_INHIBIT must stay float32-exact (< 2^24): DIO bits 0-19 from the table,
-- MIO bits 20-22 always inhibited (7340032). Controlled lines become outputs,
-- uncontrolled ones keep their direction (inhibited).
U.W(U.A.i,U.Z,U.a(U.I,1048575)+7340032)U.W(U.A.o,U.Z,1048575-U.a(U.I,1048575))U.S=1 U.E=0
else U.S=7 U.E=3 U.A_(U.w) end
-- The parse spans many loop passes and the interval timer keeps counting
-- meanwhile; the firmware hands that backlog out over the next few hundred
-- ms, so a FIRE soon after LOAD ran the first ~0.5 s of the sequence at
-- double speed (bench T7, 2026-12-04). Restart the interval to drop it.
LJ.IntervalConfig(0,U.K.k)
U.P()
end
function U.Q(r)
U.S=5 U.E=r U.t=0 U.i=1 U.o=0
if U.M==0 then U.A_(U.w)U.S=6 end
U.P()
end
function U.C_()
local c=U.R(U.A.q,U.z)
if c==0 then return end
U.W(U.A.q,U.z,0)
if c==1 and U.S==0 then U.L()
elseif c==2 and U.S==1 then
if U.R(U.A.a,U.z)==U.K.m then
U.W(U.A.a,U.z,0)
local t=U.R(U.A.t,U.z)U.H=(t>0)and t or U.K.h
U.A_(U.w)U.h=U.R(U.A.h,U.z)U.j=0 U.S=2 U.P()
end
elseif c==3 and U.S==2 then
-- t=0 is this tick: drop any pending interval backlog and stop the
-- current catch-up batch (U.F) so no queued tick advances the clock
LJ.IntervalConfig(0,U.K.k)U.F=1 U.S=3 U.t=0 U.i=1 U.o=0 U.P()
elseif c==4 then
if U.S==3 then U.Q(2) elseif U.S==2 then U.A_(U.w)U.S=6 U.E=2 U.P() end
elseif c==5 and(U.S==1 or U.S==4 or U.S==6 or U.S==7) then
if U.N>0 then U.A_(U.w) end
U.S=0 U.E=0 U.i=0 U.t=0 U.P()
end
end
function U.K_()
-- mid-LOAD: one slice per main-loop pass, then let the firmware run (U.F)
if U.Ls then U.Lc() U.F=1 return end
U.C_()
if U.S==2 then
local hb=U.R(U.A.h,U.z)
if hb~=U.h then U.h=hb U.j=0 else U.j=U.j+1 end
if U.j>U.H then U.Q(1) end
return
end
if U.S==3 then
U.t=U.t+1
while U.i<=U.N and U.T[U.i]<=U.t do U.A_(U.V[U.i])U.i=U.i+1 end
if U.G>0 then
if U.a(U.p,U.g)~=0 then U.o=U.o+1 if U.o>U.G then U.A_(U.a(U.p,4194303-U.g))U.Q(4) return end
else U.o=0 end
end
local hb=U.R(U.A.h,U.z)
if hb~=U.h then U.h=hb U.j=0 else U.j=U.j+1 end
if U.j>U.H then U.Q(1) return end
if U.i>U.N then U.S=4 U.P() return end
U.W(U.A.u,U.z,U.i)
if U.a(U.t,15)==0 then U.W(U.A.m,U.Z,U.t) end
return
end
if U.S==5 then
U.t=U.t+1
while U.i<=U.M and U.X[U.i]<=U.t do U.A_(U.Y[U.i])U.i=U.i+1 end
if U.i>U.M then U.A_(U.w)U.S=6 U.P() return end
U.W(U.A.u,U.z,U.i)
if U.a(U.t,15)==0 then U.W(U.A.m,U.Z,U.t) end
end
end
U.W(U.A.v,U.z,U.K.v)U.P()
LJ.IntervalConfig(0,U.K.k)
while true do
local x=LJ.CheckInterval(0)
if x and x>0 then
if x>250 and(U.S==3 or U.S==5) then U.Q(5) end
if x>1000 then x=1000 end
for i=1,x do U.K_() if U.F then U.F=nil break end end
end
end
