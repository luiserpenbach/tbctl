import { useEffect, useState } from "react";

// One confirmation gesture for everything that acts on hardware (valves,
// igniter, ARM, FIRE): hold Ctrl (Cmd on a Mac) and click. A plain click
// never acts; it only shows what the modifier click would do. ABORT is not
// gated: it stays a single click and Esc Esc.

export const isConfirmClick = (e: { ctrlKey: boolean; metaKey: boolean }) => e.ctrlKey || e.metaKey;

/** A hint line that clears itself: `[text, show]`. */
export function useHint(ms = 2500): [string, (text: string) => void] {
  const [hint, setHint] = useState("");
  useEffect(() => {
    if (!hint) return;
    const h = setTimeout(() => setHint(""), ms);
    return () => clearTimeout(h);
  }, [hint, ms]);
  return [hint, setHint];
}
