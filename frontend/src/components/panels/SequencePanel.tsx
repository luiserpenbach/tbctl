import { useCallback, useEffect, useRef, useState } from "react";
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
import { seqErrorText } from "../../types";

const fmtT = (t: number) => (Number.isInteger(t) ? t.toFixed(1) : String(+t.toFixed(3)));
const bound = (b: BoundCfg) =>
  `${b.min != null ? ` ≥ ${b.min}` : ""}${b.min != null && b.max != null ? " and" : ""}${b.max != null ? ` ≤ ${b.max}` : ""}`;

/** Limits of the sequence as a table, one tab per group (before arming,
 *  always active, and each named abort set). */
function Conditions({ cfg, activeSets }: { cfg: SequenceConfig; activeSets: string[] }) {
  const groups = [
    { id: "pre", label: "Before arming", hint: "Must hold to arm.", rows: cfg.preconditions, hold: false },
    { id: "always", label: "Always", hint: "Aborts when violated, from arming to the end.", rows: cfg.redlines, hold: true },
    ...Object.entries(cfg.abort_sets ?? {}).map(([name, rows]) => ({
      id: `set:${name}`,
      label: name,
      hint: "Aborts when violated while a step has this set activated.",
      rows,
      hold: true,
    })),
  ].filter((g) => g.rows.length > 0 || g.id.startsWith("set:"));
  const [tab, setTab] = useState("");
  if (groups.length === 0) return null;
  const cur = groups.find((g) => g.id === tab) ?? groups[0];
  const num = (v?: number) => (v == null ? <span className="dim">–</span> : v);
  return (
    <div className="seq-cond">
      <div className="seq-cond-tabs" role="tablist" aria-label="Conditions">
        {groups.map((g) => (
          <button
            key={g.id}
            role="tab"
            aria-selected={g.id === cur.id}
            className={`seq-cond-tab${g.id === cur.id ? " active" : ""}`}
            onClick={() => setTab(g.id)}
          >
            {g.id.startsWith("set:") && activeSets.includes(g.label) && (
              <span className="seq-cond-live" title="active now" />
            )}
            {g.label}
            <span className="seq-cond-count">{g.rows.length}</span>
          </button>
        ))}
      </div>
      <div className="seq-cond-hint">{cur.hint}</div>
      {cur.rows.length > 0 ? (
        <table className="seq-cond-table">
          <thead>
            <tr>
              <th>Channel</th>
              <th className="n">Min</th>
              <th className="n">Max</th>
              {cur.hold && <th className="n" title="how long the value must stay outside before it aborts">Hold</th>}
            </tr>
          </thead>
          <tbody>
            {cur.rows.map((r, i) => (
              <tr key={i}>
                <td>{r.tag}</td>
                <td className="n">{num(r.min)}</td>
                <td className="n">{num(r.max)}</td>
                {cur.hold && <td className="n">{r.persist_ms != null ? `${r.persist_ms} ms` : num()}</td>}
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <div className="seq-cond-hint">No limits in this set.</div>
      )}
    </div>
  );
}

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

  const canReset = ["DONE", "ABORTED", "FAULT", "LOADED"].includes(state);
  const selectedLoaded = loadedName === selected && state !== "IDLE" && state !== "—";

  // abort conditions the host watches right now (live over the WebSocket,
  // the 2 s status poll is the fallback)
  const watching = seq?.redlines_armed ?? status?.sequencer.redlines_armed ?? false;
  const activeSets = seq?.abort_sets ?? status?.sequencer.abort_sets ?? [];
  const watchCfg = selectedLoaded && preview?.name === selected ? preview : null;
  // the abort condition that stopped the run, until the operator resets
  const abortCause =
    state === "ABORTING" || state === "ABORTED"
      ? (seq?.abort_cause ?? status?.sequencer.abort_cause ?? null)
      : null;
  // while it runs: the step reached last is marked and kept in view
  const stepsLive = state === "RUNNING" && selectedLoaded && preview?.name === selected;
  const elapsedMs = seq?.elapsed_ms ?? 0;
  const curStep = stepsLive ? (preview?.steps ?? []).reduce((cur, st, i) => (st.t * 1000 <= elapsedMs ? i : cur), -1) : -1;
  const curRowRef = useRef<HTMLTableRowElement>(null);
  useEffect(() => {
    if (curStep >= 0) curRowRef.current?.scrollIntoView({ block: "nearest" });
  }, [curStep]);
  const limitText = (b: BoundCfg) => `${b.tag}${bound(b)}`;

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
        {seq && seq.error !== "NONE" && !abortCause && (
          <span className="chip bad" title={seq.error}>
            <span className="dot" />
            {seqErrorText(seq.error)}
          </span>
        )}
        <div className="seq-meta">
          {live ? (
            <>
              <span className="k">step {seq?.cur_step ?? 0}</span>
              <span className="v">T+ {((seq?.elapsed_ms ?? 0) / 1000).toFixed(2)} s</span>
            </>
          ) : (
            loadedName && state !== "IDLE" && <span className="v">{loadedName}</span>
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

      {abortCause && (
        <div className="seq-cause" role="alert">
          <span className="seq-cause-k">Aborted by {abortCause.set ? `abort set ${abortCause.set}` : "abort condition"}</span>
          <span className="seq-cause-v">
            {abortCause.tag} = {abortCause.value} <span className="dim">limit {abortCause.limit}</span>
          </span>
        </div>
      )}

      {/* nothing to arm or start while it runs: the row comes back afterwards */}
      {!live && (
      <div className="seq-actions">
        <button
          className={`btn seq-go ${state === "LOADED" && controlEnabled ? "confirm-ready" : ""}`}
          disabled={state !== "LOADED" || !controlEnabled}
          title={!controlEnabled ? "Control is off: switch it on first (top bar)" : "Ctrl+click to arm"}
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
      )}

      {hint && <div className="seq-next hint">{hint}</div>}

      {watching && watchCfg && (
        <div className="seq-watch" aria-label="abort conditions watched now">
          <span className="seq-watch-label">Abort conditions</span>
          {watchCfg.redlines.length > 0 && (
            <span
              className="chip ok"
              title={`Always watched while armed:\n${watchCfg.redlines.map(limitText).join("\n")}`}
            >
              <span className="dot" />
              always · {watchCfg.redlines.length}
            </span>
          )}
          {Object.entries(watchCfg.abort_sets ?? {}).map(([name, limits]) => {
            const on = activeSets.includes(name);
            return (
              <span
                key={name}
                className={`chip ${on ? "ok" : "off"}`}
                title={`Abort set "${name}" is ${on ? "active" : "not active"}:\n${limits.map(limitText).join("\n")}`}
              >
                <span className="dot" />
                {name} · {limits.length}
              </span>
            );
          })}
          {watchCfg.redlines.length === 0 && Object.keys(watchCfg.abort_sets ?? {}).length === 0 && (
            <span className="dim">none defined</span>
          )}
        </div>
      )}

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
              {fmtT(preview.steps[preview.steps.length - 1]?.t ?? 0)} s · abort{" "}
              {preview.abort.length} steps
            </span>
          </div>
          {preview.description && <div className="seq-preview-desc">{preview.description}</div>}
          <table className="seq-preview-table">
            <tbody>
              {preview.steps.map((st, i) => (
                <tr
                  key={i}
                  ref={i === curStep ? curRowRef : undefined}
                  className={i === curStep ? "cur" : i < curStep ? "done" : undefined}
                >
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
          <Conditions cfg={preview} activeSets={watching ? activeSets : []} />
        </div>
      )}
      </div>

      {/* only while there is something to abort; the top bar shows the same key */}
      {(state === "ARMED" || state === "RUNNING") && (
      <button className="abort-btn" onClick={doAbort} title="also: press Esc twice">
        <span className="abort-key">
          ABORT
          <span className="abort-hint">ESC ESC</span>
        </span>
      </button>
      )}
    </div>
  );
}
