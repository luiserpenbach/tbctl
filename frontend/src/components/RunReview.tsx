import { useEffect, useState } from "react";
import { fetchRunChannels, type RunChannel } from "../api";
import { useStore } from "../store";
import { fmtDateTime, fmtDuration, fmtTime, runName } from "../timefmt";
import { RunAnnotations } from "./RunAnnotations";
import { RunEventsBar } from "./RunEventsBar";
import { RunReportBar } from "./RunReportBar";

// Shown above the dashboard while a recorded run is open: says plainly that
// the charts show a recording (not live data), which one, and how to get
// back. The rows below are the review tools for that run.

// The channel configuration stored in the run file, as a table that opens in
// place: what was recorded, on which input, in which unit and how fast.
function RunChannels({ runId }: { runId: string }) {
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<RunChannel[] | null>(null);
  const [err, setErr] = useState("");
  const [q, setQ] = useState("");

  useEffect(() => {
    setRows(null);
    setErr("");
  }, [runId]);
  useEffect(() => {
    if (!open || rows) return;
    fetchRunChannels(runId)
      .then((r) => setRows(r.channels))
      .catch((e) => setErr(String(e).replace(/^Error: /, "")));
  }, [open, rows, runId]);

  const needle = q.trim().toLowerCase();
  const shown = (rows ?? []).filter(
    (c) => !needle || `${c.tag} ${c.name} ${c.hw} ${c.kind}`.toLowerCase().includes(needle),
  );

  return (
    <div className="report-bar run-channels">
      <span className="microlabel" title="the channel configuration stored in this run file">
        Channels
      </span>
      <div className="run-channels-body">
        <div className="run-channels-bar">
          <button className="btn sm" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
            {open ? "Hide channel config" : "Show channel config"}
          </button>
          {open && rows && (
            <>
              <input
                className="modal-input"
                placeholder="Filter…"
                value={q}
                onChange={(e) => setQ(e.target.value)}
              />
              <span className="dim">
                {shown.length} of {rows.length} channels, as configured when the run was recorded
              </span>
            </>
          )}
          {open && !rows && !err && <span className="dim">loading…</span>}
          {err && <span className="err-text">{err}</span>}
        </div>
        {open && rows && (
          <div className="run-channels-scroll">
            <table className="runs-table compact">
              <thead>
                <tr>
                  <th>Tag</th>
                  <th>Name</th>
                  <th>Kind</th>
                  <th>Unit</th>
                  <th>Hardware</th>
                  <th>Rate</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((c) => (
                  <tr key={c.tag}>
                    <td className="mono">{c.tag}</td>
                    <td>{c.name || "—"}</td>
                    <td>{c.kind || "—"}</td>
                    <td className="mono">{c.unit || "—"}</td>
                    <td className="mono">{c.hw || "—"}</td>
                    <td className="mono" title={`rate group ${c.group}`}>
                      {c.rate_hz ? `${c.rate_hz} Hz` : "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

export function RunReview() {
  const viewMode = useStore((s) => s.viewMode);
  const setViewMode = useStore((s) => s.setViewMode);
  const setView = useStore((s) => s.setView);
  if (viewMode.mode !== "run") return null;
  const r = viewMode.run;

  return (
    <div className="run-review">
      <div className="run-review-head">
        <span className="chip warn">
          <span className="dot" />
          Recorded run — not live
        </span>
        <span className="run-review-name" title={r.run_id}>
          {runName(r.run_id)}
        </span>
        <span className="run-review-when">
          {fmtDateTime(r.t_start)} → {r.t_stop ? fmtTime(r.t_stop) : "—"}
          {r.t_stop ? ` · ${fmtDuration(r.t_stop - r.t_start)}` : ""}
          {r.operator && r.operator !== "unknown" ? ` · ${r.operator}` : ""}
          {r.sequence ? ` · sequence ${r.sequence}` : ""}
        </span>
        <span className="spacer" style={{ flex: 1 }} />
        <button className="btn sm" onClick={() => setView("runs")}>
          All runs
        </button>
        <button className="btn sm primary" onClick={() => setViewMode({ mode: "live" })}>
          Back to live
        </button>
      </div>
      <RunReportBar />
      <RunAnnotations />
      <RunEventsBar />
      <RunChannels runId={r.run_id} />
    </div>
  );
}
