import { useMemo, useState, type PointerEvent as RPointerEvent } from "react";
import { useStore } from "../store";
import { EventFeed } from "./EventFeed";
import { LiveValue } from "./LiveValue";

// sidebar width and the height of the event list are dragged by the operator
// and remembered per browser
const SIZE_KEY = "tbctl.sidebar";
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
function loadSize(): { w: number; ev: number } {
  try {
    const s = JSON.parse(localStorage.getItem(SIZE_KEY) ?? "{}");
    return { w: clamp(Number(s.w) || 248, 200, 640), ev: clamp(Number(s.ev) || 200, 60, 2000) };
  } catch {
    return { w: 248, ev: 200 };
  }
}

export function Sidebar() {
  const channels = useStore((s) => s.channels);
  const status = useStore((s) => s.status);
  const [query, setQuery] = useState("");
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [size, setSize] = useState(loadSize);

  // drag a handle: "w" = right edge (width), "ev" = line above the events
  const startDrag = (axis: "w" | "ev") => (e: RPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const start = { x: e.clientX, y: e.clientY, ...size };
    const side = e.currentTarget.closest(".sidebar") as HTMLElement | null;
    const maxEv = (side?.clientHeight ?? 600) - 140;
    let cur = size;
    const move = (m: PointerEvent) => {
      cur =
        axis === "w"
          ? { ...cur, w: clamp(start.w + m.clientX - start.x, 200, Math.min(640, window.innerWidth * 0.6)) }
          : { ...cur, ev: clamp(start.ev - (m.clientY - start.y), 60, Math.max(60, maxEv)) };
      setSize(cur);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      document.body.classList.remove("resizing");
      localStorage.setItem(SIZE_KEY, JSON.stringify(cur));
      // charts measure their container: let them catch up with the new width
      window.dispatchEvent(new Event("resize"));
    };
    document.body.classList.add("resizing");
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const groups = useMemo(() => {
    const q = query.toLowerCase();
    const filtered = channels.filter((c) => c.tag.toLowerCase().includes(q));
    const by = new Map<string, typeof filtered>();
    for (const c of filtered) {
      const ns = c.tag.split(".")[0];
      if (!by.has(ns)) by.set(ns, []);
      by.get(ns)!.push(c);
    }
    return [...by.entries()].sort(([a], [b]) => a.localeCompare(b));
  }, [channels, query]);

  const toggle = (ns: string) =>
    setCollapsed((s) => {
      const next = new Set(s);
      if (next.has(ns)) next.delete(ns);
      else next.add(ns);
      return next;
    });

  return (
    <aside className="sidebar" style={{ width: size.w }}>
      <input
        className="search"
        placeholder="Filter channels…"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      <div className="tree">
        {groups.map(([ns, chans]) => (
          <div key={ns}>
            <div className="group-header" onClick={() => toggle(ns)}>
              {collapsed.has(ns) ? "▸" : "▾"} {ns} ({chans.length})
            </div>
            {!collapsed.has(ns) &&
              chans.map((c) => {
                const isOutput = c.kind === "valve" || c.kind === "igniter";
                // outputs come from status; inputs update in place (LiveValue)
                const out = isOutput ? (status?.outputs[c.tag] ?? "—") : "";
                const lit = out === "open" || out === "on";
                return (
                  <div
                    key={c.tag}
                    className={`chan ${isOutput ? "output" : ""}`}
                    title={c.name ? `${c.name} · ${c.hw}` : c.hw}
                  >
                    <span>{c.tag.slice(ns.length + 1)}</span>
                    <span className={`val ${isOutput ? (lit ? "on" : "off") : ""}`}>
                      {isOutput ? out : <LiveValue tag={c.tag} format={fmt} />}
                      {!isOutput && c.unit && <span className="unit">{c.unit}</span>}
                    </span>
                  </div>
                );
              })}
          </div>
        ))}
      </div>
      <div className="side-split" title="drag to resize the event list" onPointerDown={startDrag("ev")} />
      <div className="event-wrap" style={{ height: size.ev }}>
        <EventFeed />
      </div>
      <div className="side-resize" title="drag to resize the sidebar" onPointerDown={startDrag("w")} />
    </aside>
  );
}

function fmt(v: number | null): string {
  if (v === null) return "—";
  const a = Math.abs(v);
  return v.toFixed(a >= 100 ? 0 : a >= 10 ? 1 : 2);
}
