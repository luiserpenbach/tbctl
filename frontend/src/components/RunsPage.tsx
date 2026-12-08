import { useEffect, useMemo, useState } from "react";
import { fetchRuns, runCsvUrl, runHopperCsvUrl, runHopperMapUrl } from "../api";
import { useStore } from "../store";
import { fmtDateTime, fmtDuration, fmtTime, runName } from "../timefmt";
import { isReadable, OUTCOME_LABEL, type RunMeta } from "../types";
import { RecorderModal } from "./panels/RecorderPanel";

// Every recording the node has stored, newest first. "Review" replays a run
// on the dashboard (the charts show the recorded data instead of live
// telemetry); the downloads are the hand-over to hopper-test-lab.

export function RunsPage() {
  const runs = useStore((s) => s.runs);
  const setRuns = useStore((s) => s.setRuns);
  const channels = useStore((s) => s.channels);
  const status = useStore((s) => s.status);
  const viewMode = useStore((s) => s.viewMode);
  const setViewMode = useStore((s) => s.setViewMode);
  const setView = useStore((s) => s.setView);
  const overlayRuns = useStore((s) => s.overlayRuns);
  const toggleOverlayRun = useStore((s) => s.toggleOverlayRun);
  const [query, setQuery] = useState("");
  const [recOpen, setRecOpen] = useState(false);
  const [err, setErr] = useState("");

  const recording = status?.recording.active ?? false;
  // refetch when a recording starts or stops, wherever that happened
  useEffect(() => {
    fetchRuns()
      .then((r) => {
        setRuns(r.runs);
        setErr("");
      })
      .catch((e) => setErr(String(e)));
  }, [setRuns, recording]);

  const allTags = useMemo(() => channels.filter(isReadable).map((c) => c.tag), [channels]);
  const shown = useMemo(() => {
    const q = query.toLowerCase().trim();
    if (!q) return runs;
    return runs.filter(
      (r) =>
        r.run_id.toLowerCase().includes(q) ||
        (r.tags ?? []).some((t) => t.toLowerCase().includes(q)) ||
        (r.outcome ? OUTCOME_LABEL[r.outcome].toLowerCase().includes(q) : false) ||
        (r.sequence ?? "").toLowerCase().includes(q) ||
        r.notes.toLowerCase().includes(q) ||
        r.operator.toLowerCase().includes(q),
    );
  }, [runs, query]);

  const reviewing = viewMode.mode === "run" ? viewMode.run.run_id : null;
  const review = (r: RunMeta) => {
    setViewMode({ mode: "run", run: r });
    setView("dashboard");
  };

  return (
    <div className="editor-page runs-page">
      <div className="editor-head">
        <span className="modal-title">Runs</span>
        <span className="runs-sub">
          Recorded data, newest first. Review replays a run on the dashboard; the downloads go to
          Hopper Test Lab.
        </span>
        <span className="spacer" style={{ flex: 1 }} />
        <input
          className="modal-input"
          style={{ width: 240, flex: "none" }}
          placeholder="Filter by name, tag, outcome, operator…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <button className={`btn ${recording ? "" : "primary"}`} onClick={() => setRecOpen(true)}>
          {recording ? "Recording… open" : "New recording"}
        </button>
      </div>

      {err && <div className="err-text">{err}</div>}
      {recording && status?.recording.t_start && (
        <div className="runs-live">
          <span className="rec-dot" />
          Recording since {fmtDateTime(status.recording.t_start)} — it appears in this list when it
          is stopped.
        </div>
      )}

      {runs.length === 0 ? (
        <div className="placeholder">
          No recordings yet. Start one with "New recording" or the Rec indicator in the top bar.
        </div>
      ) : (
        <div className="runs-table-wrap">
          <table className="runs-table">
            <thead>
              <tr>
                <th>Run</th>
                <th>Started</th>
                <th>Ended</th>
                <th>Duration</th>
                <th>Operator</th>
                <th>Sequence</th>
                <th title="automatic checks from configs/review.yaml">Checks</th>
                <th>Outcome</th>
                <th>Notes</th>
                <th style={{ textAlign: "right" }}>Actions</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((r) => {
                const active = reviewing === r.run_id;
                const overlaid = overlayRuns.some((o) => o.run_id === r.run_id);
                const rs = r.report_summary;
                return (
                  <tr key={r.run_id} className={active ? "active" : ""} onDoubleClick={() => review(r)}>
                    <td>
                      <span className="run-name" title={r.run_id}>
                        {runName(r.run_id)}
                      </span>
                      {(r.tags ?? []).map((t) => (
                        <span key={t} className="run-tag">
                          {t}
                        </span>
                      ))}
                    </td>
                    <td className="mono">{fmtDateTime(r.t_start)}</td>
                    <td className="mono">{r.t_stop ? fmtTime(r.t_stop) : "—"}</td>
                    <td className="mono">{r.t_stop ? fmtDuration(r.t_stop - r.t_start) : "—"}</td>
                    <td>{r.operator && r.operator !== "unknown" ? r.operator : "—"}</td>
                    <td className="mono">{r.sequence || "—"}</td>
                    <td>
                      {rs ? (
                        <span className={`chip ${rs.failed > 0 ? "bad" : "ok"}`}>
                          <span className="dot" />
                          {rs.failed > 0 ? `${rs.failed} failed` : `${rs.passed}/${rs.total}`}
                        </span>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td>
                      {r.outcome ? (
                        <span className={`outcome-text ${r.outcome}`}>{OUTCOME_LABEL[r.outcome]}</span>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td className="runs-notes" title={r.notes}>
                      {r.notes || "—"}
                    </td>
                    <td className="runs-actions">
                      {reviewing && !active && (
                        <button
                          className={`btn sm ${overlaid ? "active" : ""}`}
                          title="draw this run on top of the reviewed one (dashed, aligned at FIRE)"
                          onClick={() => toggleOverlayRun(r)}
                        >
                          {overlaid ? "Overlaid" : "Overlay"}
                        </button>
                      )}
                      <a className="btn sm" href={runCsvUrl(r.run_id, allTags)} download title="all input channels as CSV">
                        CSV
                      </a>
                      <a
                        className="btn sm"
                        href={runHopperCsvUrl(r.run_id)}
                        download
                        title="full-run CSV in the Hopper Test Lab import format (drop it into Imports)"
                      >
                        Test Lab CSV
                      </a>
                      <a
                        className="btn sm"
                        href={runHopperMapUrl(r.run_id)}
                        download={`${r.run_id}.channel-map.json`}
                        title="Hopper Test Lab channel map for this run (names, units, classes)"
                      >
                        Channel map
                      </a>
                      <button className={`btn sm ${active ? "" : "primary"}`} onClick={() => review(r)}>
                        {active ? "Reviewing" : "Review"}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {shown.length === 0 && <div className="placeholder">no run matches "{query}"</div>}
        </div>
      )}
      {recOpen && <RecorderModal onClose={() => setRecOpen(false)} />}
    </div>
  );
}
