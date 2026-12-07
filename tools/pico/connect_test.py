"""Open the PicoScope, print its identity, take one untriggered 10 ms capture on A."""

import numpy as np
from ps3000a import PS3000A

with PS3000A() as s:
    for k in ("variant", "serial", "driver", "usb", "hw"):
        print(f"{k:8s} {s.info(k)}")
    for ch in "ABCD":
        s.channel(ch, enabled=(ch == "A"), range_v=5)
    s.digital_port(0x80, False)
    s.digital_port(0x81, False)
    tb, dt = s.timebase(10000, 1e-6)
    s.no_trigger()
    s.run_block(0, 10000, tb)
    ok = s.wait(5)
    print("timebase", tb, "dt", dt, "ready", ok)
    if ok:
        a = s.read(["A"])["A"]
        print(f"A: n={len(a)} mean={np.mean(a):.3f} V min={a.min():.3f} max={a.max():.3f}")
