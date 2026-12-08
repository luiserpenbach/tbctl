import { useEffect, useState } from "react";
import { fetchRunReport, fetchRuns, patchRunMeta, rerunRunReport, type RunReport } from "../api";
import { useStore } from "../store";
import { OUTCOME_LABEL, type Outcome } from "../types";

const OUTCOMES = Object.keys(OUTCOME_LABEL) as Outcome[];

// Two rows of the run review: the operator's verdict (outcome + tags, both
// exported to hopper-test-lab) and the automatic checks (pass/fail per rule
// of configs/review.yaml, evaluated on the recorded data).

function fmtVal(v: number | null): string {
  if (v === null) return "—";
  const a = Math.abs(v);
  return v.toFixed(a >= 100 ? 0 : a >= 10 ? 1 : 2);
}

function limitText(r: { limit_min: number | null; limit_max: number | null }): string {
  if (r.limit_min !== null && r.limit_max !== null) return `${r.limit_min}…${r.limit_max}`;
  if (r.limit_max !== null) return `≤ ${r.limit_max}`;
  return `≥ ${r.limit_min}`;
}

export function RunReportBar() {
  const viewMode = useStore((s) => s.viewMode);
  const setRuns = useStore((s) => s.setRuns);
  const setViewMode = useStore((s) => s.setViewMode);
  const [report, setReport] = useState<RunReport | null>(null);
  const [msg, setMsg] = useState("");
  const [tagText, setTagText] = useState("");
  const runId = viewMode.mode === "run" ? viewMode.run.run_id : null;
  const run = viewMode.mode === "run" ? viewMode.run : null;

  useEffect(() => {
    setReport(null);
    setMsg("");
    setTagText(run?.tags?.join(", ") ?? "");
    if (runId)
      fetchRunReport(runId)
        .then((r) => setReport(r.report))
        .catch((e) => setMsg(String(e)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runId]);

  if (!runId || !run) return null;

  // patch meta, refresh the runs list, and keep the selected run in sync
  const saveMeta = (body: Parameters<typeof patchRunMeta>[1]) =>
    patchRunMeta(runId, body)
      .then(async () => {
        const runs = (await fetchRuns()).runs;
        setRuns(runs);
        const fresh = runs.find((r) => r.run_id === runId);
        if (fresh) setViewMode({ mode: "run", run: fresh });
      })
      .catch((e) => setMsg(String(e).replace(/^Error: /, "")));

  const rerun = () =>
    rerunRunReport(runId)
      .then((r) => {
        setReport(r.report);
        setMsg("");
      })
      .catch((e) => setMsg(String(e).replace(/^Error: /, "")));

  const saveTags = () => saveMeta({ tags: tagText.split(",").map((t) => t.trim()).filter(Boolean) });

  return (
    <>
      <div className="report-bar">
        <span className="microlabel" title="your verdict on this run; exported to Hopper Test Lab">
          Outcome
        </span>
        {OUTCOMES.map((o) => (
          <button
            key={o}
            className={`btn sm outcome-btn ${o} ${run.outcome === o ? "active" : ""}`}
            title={run.outcome === o ? "click to clear" : `mark this run as ${OUTCOME_LABEL[o]}`}
            onClick={() => saveMeta(run.outcome === o ? { clear_outcome: true } : { outcome: o })}
          >
            {OUTCOME_LABEL[o]}
          </button>
        ))}
        <span className="microlabel" style={{ marginLeft: 10 }}>
          Tags
        </span>
        <input
          className="modal-input"
          style={{ width: 200, flex: "none" }}
          placeholder="e.g. coldflow, nozzle-b"
          value={tagText}
          onChange={(e) => setTagText(e.target.value)}
          onBlur={saveTags}
          onKeyDown={(e) => e.key === "Enter" && saveTags()}
        />
        <span className="spacer" style={{ flex: 1 }} />
        <button
          className="btn sm"
          title="copy a link that opens this run, dashboard and overlays on another machine"
          onClick={() =>
            navigator.clipboard
              .writeText(window.location.href)
              .then(() => setMsg("link copied"))
              .catch(() => setMsg(window.location.href))
          }
        >
          Copy link
        </button>
        {msg && <span style={{ fontSize: 11.5, color: "var(--amber)" }}>{msg}</span>}
      </div>
      <div className="report-bar">
        <span
          className="microlabel"
          title="limits from configs/review.yaml, checked against the recorded data of this run"
        >
          Automatic checks
        </span>
        {report === null && <span className="report-none">not evaluated yet</span>}
        {report && report.results.length === 0 && (
          <span className="report-none">no rule applies to this run</span>
        )}
        {report?.summary && report.results.length > 0 && (
          <span
            className={`chip ${report.summary.failed > 0 ? "bad" : "ok"}`}
            title={`sequence: ${report.sequence ?? "none"}`}
          >
            <span className="dot" />
            {report.summary.failed > 0
              ? `${report.summary.failed} failed`
              : `${report.summary.passed}/${report.summary.total} passed`}
          </span>
        )}
        {report?.results.map((r) => (
          <span
            key={r.name}
            className={`report-rule ${r.passed === true ? "pass" : r.passed === false ? "fail" : "skip"}`}
            title={r.skipped ?? `${r.metric}(${r.tag}) over ${r.window} window · limit ${limitText(r)}`}
          >
            {r.name} {r.skipped ? "skipped" : `${fmtVal(r.value)} ${r.passed ? "✓" : "✗"}`}
          </span>
        ))}
        <button className="btn sm" onClick={rerun} title="run the rules of configs/review.yaml on this run again">
          {report ? "Check again" : "Run checks"}
        </button>
      </div>
    </>
  );
}
