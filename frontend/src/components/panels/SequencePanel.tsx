import { useCallback, useEffect, useState } from "react";
import {
  abortSequence,
  armSequence,
  fetchSequenceConfig,
  fetchSequences,
  fireSequence,
  loadSequence,
  resetSequence,
  type BoundCfg,
  type CompileReport,
  type SequenceConfig,
  type SequenceInfo,
} from "../../api";
import { isConfirmClick, useHint } from "../../confirm";
import { useStore } from "../../store";

const fmtT = (t: number) => (Number.isInteger(t) ? t.toFixed(1) : String(+t.toFixed(3)));
const bound = (b: BoundCfg) =>
  `${b.min != null ? ` ≥ ${b.min}` : ""}${b.min != null && b.max != null ? " and" : ""}${b.max != null ? ` ≤ ${b.max}` : ""}`;

export function SequencePanel() {
  const seq = useStore((s) => s.seqStatus);
  const status = useStore((s) => s.status);
  const [sequences, setSequences] = useState<SequenceInfo[]>([]);
  const [selected, setSelected] = useState("");
  const [report, setReport] = useState<CompileReport | null>(null);
  const [hint, setHint] = useHint();
  const [err, setErr] = useState("");
  // steps of the selected sequence, shown before it is loaded
  const [preview, setPreview] = useState<SequenceConfig | null>(null);
  useEffect(() => {
    if (!selected) return;
    let stale = false;
    fetchSequenceConfig(selected)
      .then((r) => !stale && setPreview(r.config))
      .catch(() => !stale && setPreview(null));
    return () => {
      stale = true;
    };
  }, [selected]);

  const state = seq?.state ?? "—";
  // re-read the list whenever the sequencer changes state, so a sequence
  // loaded from another client (or the API) shows up here as loaded
  useEffect(() => {
    fetchSequences()
      .then((r) => {
        setSequences(r.sequences);
        const loaded = r.sequences.find((s) => s.loaded);
        if (loaded) setSelected(loaded.name);
        else setSelected((cur) => cur || r.sequences[0]?.name || "");
      })
      .catch(() => {});
  }, [state]);

  const doAbort = useCallback(() => {
    abortSequence().catch((e) => setErr(String(e)));
  }, []);

  // Esc-Esc -> ABORT (global while this panel is mounted)
  useEffect(() => {
    let lastEsc = 0;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        const now = Date.now();
        if (now - lastEsc < 600) doAbort();
        lastEsc = now;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [doAbort]);

  const controlEnabled = status?.control_enabled ?? false;
  const run = async (fn: () => Promise<unknown>) => {
    setErr("");
    try {
      await fn();
    } catch (e) {
      setErr(String(e).replace(/^Error: /, ""));
    }
  };

  const doLoad = () =>
    run(async () => {
      setReport(null);
      setReport((await loadSequence(selected)) as CompileReport);
    });

  const progress =
    state === "RUNNING" && report ? Math.min(1, (seq?.elapsed_ms ?? 0) / report.duration_ms) : null;

  const loadedName = sequences.find((s) => s.loaded)?.name ?? (report ? selected : "");
  const live = state === "RUNNING" || state === "ABORTING";

  // what the operator has to do next, in plain words
  const next = !selected
    ? "No sequences found"
    : state === "IDLE" || state === "—"
      ? "Next: load the selected sequence"
      : state === "LOADED"
        ? controlEnabled
          ? "Next: Ctrl+click Arm"
          : "Next: switch Control to Live (top right), then arm"
        : state === "ARMED"
          ? "Next: Ctrl+click Run — Abort disarms"
          : state === "RUNNING"
            ? "Running — Abort stops it"
            : ["DONE", "ABORTED", "FAULT"].includes(state)
              ? "Finished — Reset to load again"
              : "";
  const canReset = ["DONE", "ABORTED", "FAULT", "LOADED"].includes(state);
  const selectedLoaded = loadedName === selected && state !== "IDLE" && state !== "—";

  return (
    <div className="seq-panel">
      <div className="seq-row">
        <select
          className="seq-select"
          value={selected}
          onChange={(e) => {
            setSelected(e.target.value);
            setReport(null);
          }}
        >
          {sequences.map((s) => (
            <option key={s.name} value={s.name}>
              {s.name} ({s.n_steps} steps)
            </option>
          ))}
        </select>
        <button
          className={`btn ${state === "IDLE" && selected ? "primary" : ""}`}
          onClick={doLoad}
          disabled={!selected || live || state === "ARMED"}
          title="compile the selected sequence and send it to the T7"
        >
          {selectedLoaded ? "Reload" : "Load"}
        </button>
        {status?.checklist && (
          <span
            className={`chip ${status.checklist.checked === status.checklist.total ? "ok" : "warn"}`}
            title={`checklist ${status.checklist.name}`}
          >
            <span className="dot" />
            {status.checklist.checked}/{status.checklist.total}
          </span>
        )}
      </div>

      <div className={`seq-hero state-${state}`}>
        <span className="seq-state-word">{state}</span>
        {seq && seq.error !== "NONE" && <span className="chip bad"><span className="dot" />{seq.error}</span>}
        <div className="seq-meta">
          {live ? (
            <>
              <span className="k">step {seq?.cur_step ?? 0}</span>
              <span className="v">T+ {((seq?.elapsed_ms ?? 0) / 1000).toFixed(2)} s</span>
            </>
          ) : (
            <span className="v">{loadedName || "—"}</span>
          )}
        </div>
        {canReset && (
          <button
            className="btn sm"
            title="unload the sequence and go back to idle"
            onClick={() => run(resetSequence)}
          >
            Reset
          </button>
        )}
      </div>

      <div className="seq-actions">
        <button
          className={`btn seq-go ${state === "LOADED" && controlEnabled ? "confirm-ready" : ""}`}
          disabled={state !== "LOADED" || !controlEnabled}
          title={!controlEnabled ? "enable control mode first" : "Ctrl+click to arm"}
          onClick={(ev) =>
            isConfirmClick(ev)
              ? run(async () => armSequence(selected))
              : setHint("Hold Ctrl and click Arm to arm the sequence")
          }
        >
          <span className="seq-go-n">1</span>
          Arm
        </button>
        <span className="seq-arrow" aria-hidden>
          →
        </span>
        <button
          className={`btn seq-go ${state === "ARMED" ? "fire-ready" : ""}`}
          disabled={state !== "ARMED"}
          title="Ctrl+click to run the sequence"
          onClick={(ev) =>
            isConfirmClick(ev)
              ? run(async () => fireSequence(selected))
              : setHint("Hold Ctrl and click Run to start the sequence")
          }
        >
          <span className="seq-go-n">2</span>
          Run
        </button>
      </div>

      <div className={`seq-next ${hint ? "hint" : ""}`}>{hint || next}</div>

      <div className="seq-scroll">
      {progress !== null && (
        <div className="progress-outer">
          <div className="progress-inner" style={{ width: `${progress * 100}%` }} />
        </div>
      )}
      {err && <div className="err-text">{err}</div>}

      {report && (
        <div className="seq-report">
          <span
            className={`chip ${report.crc_match ? "ok" : "bad"}`}
            title={`The T7 read the sequence back and its checksum ${
              report.crc_match ? "matches" : "does NOT match"
            } what was sent (CRC 0x${report.crc16.toString(16).toUpperCase().padStart(4, "0")})`}
          >
            <span className="dot" />
            {report.crc_match ? "Stored on T7 — verified" : "T7 copy differs — load again"}
          </span>
          {report.warnings.map((w, i) => (
            <span key={i} className="chip warn">
              <span className="dot" />
              {w}
            </span>
          ))}
        </div>
      )}

      {preview && preview.name === selected && (
        <div className="seq-preview">
          <div className="seq-preview-head">
            <span>{selectedLoaded ? "Loaded steps" : "Preview — not loaded yet"}</span>
            <span className="dim">
              {preview.steps.length} steps · {fmtT(preview.steps[preview.steps.length - 1]?.t ?? 0)} s · abort{" "}
              {preview.abort.length} steps
            </span>
          </div>
          {preview.description && <div className="seq-preview-desc">{preview.description}</div>}
          <table className="seq-preview-table">
            <tbody>
              {preview.steps.map((st, i) => (
                <tr key={i}>
                  <td className="t">T+{fmtT(st.t)} s</td>
                  <td>
                    {Object.entries(st.set).length === 0 &&
                      Object.keys(st.abort_sets ?? {}).length === 0 && (
                        <span className="dim">no change</span>
                      )}
                    {Object.entries(st.abort_sets ?? {}).map(([name, a]) => (
                      <span
                        key={`a-${name}`}
                        className={`seq-set ${a === "activate" ? "on" : ""}`}
                        title="abort conditions switched by this step"
                      >
                        abort set {name} <b>{a}</b>
                      </span>
                    ))}
                    {Object.entries(st.set).map(([tag, v]) => (
                      <span key={tag} className={`seq-set ${v === "open" || v === "on" ? "on" : ""}`}>
                        {tag} <b>{v}</b>
                      </span>
                    ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {(preview.redlines.length > 0 ||
            preview.preconditions.length > 0 ||
            Object.keys(preview.abort_sets ?? {}).length > 0) && (
            <div className="seq-report">
              {preview.preconditions.map((r) => (
                <span key={`p-${r.tag}`} className="chip" title="must hold before arming">
                  needs {r.tag}
                  {bound(r)}
                </span>
              ))}
              {preview.redlines.map((r) => (
                <span key={`r-${r.tag}`} className="chip" title="aborts the sequence when violated">
                  aborts if {r.tag} leaves
                  {bound(r)}
                </span>
              ))}
              {Object.entries(preview.abort_sets ?? {}).flatMap(([name, limits]) =>
                limits.map((r) => (
                  <span
                    key={`s-${name}-${r.tag}`}
                    className="chip"
                    title={`aborts the sequence when violated while abort set "${name}" is activated`}
                  >
                    {name}: aborts if {r.tag} leaves
                    {bound(r)}
                  </span>
                )),
              )}
            </div>
          )}
        </div>
      )}
      </div>

      <button className="abort-btn" onClick={doAbort} title="also: press Esc twice">
        <span className="abort-key">
          ABORT
          <span className="abort-hint">ESC ESC</span>
        </span>
      </button>
    </div>
  );
}
