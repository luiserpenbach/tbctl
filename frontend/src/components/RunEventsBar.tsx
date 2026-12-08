import { useEffect, useState } from "react";
import { fetchRunEvents } from "../api";
import { useStore } from "../store";
import type { EventRecord } from "../types";

// Collapsible time-ordered event lane for the selected run (tier 2):
// valve commands, sequence lifecycle, notes, aborts — with +t offsets so
// review reads like a timeline. Colors match the chart markers.

const COLOR: Record<string, string> = {
  seq_fired: "var(--green)",
  seq_abort_commanded: "var(--red)",
  seq_terminal: "var(--red)",
  redline_tripped: "var(--amber)",
  note: "var(--accent)",
};

function eventText(e: EventRecord): string {
  const extras = Object.entries(e)
    .filter(([k]) => !["event", "time", "iso", "run_id"].includes(k))
    .map(([, v]) => String(v))
    .join(" ");
  return `${e.event} ${extras}`.trim();
}

export function RunEventsBar() {
  const viewMode = useStore((s) => s.viewMode);
  const [events, setEvents] = useState<EventRecord[]>([]);
  const [open, setOpen] = useState(false);
  const key = events.filter((e) => e.event in COLOR);
  const runId = viewMode.mode === "run" ? viewMode.run.run_id : null;
  const tStart = viewMode.mode === "run" ? viewMode.run.t_start : 0;

  useEffect(() => {
    setEvents([]);
    setOpen(false);
    if (runId)
      fetchRunEvents(runId)
        .then((r) => setEvents(r.events))
        .catch(() => {});
  }, [runId]);

  if (!runId || events.length === 0) return null;

  return (
    <div className="report-bar">
      <span className="microlabel" title="what the node logged during this run: sequence steps, valve commands, notes, aborts">
        Event log
      </span>
      {!open && key.length === 0 && <span className="report-none" title="no run, abort, redline or note in this recording">none</span>}
      {(open ? events : key).map((e, i) => (
        <span
          key={i}
          className="ann-row"
          style={{ color: COLOR[e.event] ?? "var(--text-dim)" }}
          title={new Date(e.time * 1000).toISOString()}
        >
          +{Math.max(0, e.time - tStart).toFixed(1)}s {eventText(e).slice(0, 60)}
        </span>
      ))}
      <button className="btn sm" onClick={() => setOpen(!open)}>
        {open ? "Key events only" : `Show all ${events.length}`}
      </button>
    </div>
  );
}
