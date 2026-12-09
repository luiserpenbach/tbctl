import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { fetchRuns, postRunNote, startRun, stopRun } from "../../api";
import { useStore } from "../../store";
import { fmtDateTime, fmtDuration, fmtTime } from "../../timefmt";
import type { RunMeta } from "../../types";

// Manual data recording. Opened from the Rec indicator in the status bar
// (RecorderModal) and from the Runs page. Every
// recording started here is stored as "manual": the run id carries the start
// date and time (YYYYMMDD-HHMMSS-manual) and the run keeps its start and end.

const MANUAL_NAME = "manual";
const OPERATOR_KEY = "tbctl.operator";

export function RecorderControls({ onOpenRuns }: { onOpenRuns?: () => void }) {
  const status = useStore((s) => s.status);
  const setRuns = useStore((s) => s.setRuns);
  const [operator, setOperator] = useState(() => localStorage.getItem(OPERATOR_KEY) ?? "");
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [, setClock] = useState(0);
  const [note, setNote] = useState("");
  const [noteMsg, setNoteMsg] = useState("");
  const [last, setLast] = useState<RunMeta | null>(null); // the run just stopped

  useEffect(() => {
    const iv = setInterval(() => setClock(Date.now()), 1000);
    return () => clearInterval(iv);
  }, []);

  const rec = status?.recording;
  const elapsed = rec?.active && rec.t_start ? Math.max(0, Date.now() / 1000 - rec.t_start) : 0;

  const act = async (fn: () => Promise<void>) => {
    setBusy(true);
    setErr("");
    try {
      await fn();
    } catch (e) {
      setErr(String(e).replace(/^Error: /, ""));
    } finally {
      setBusy(false);
    }
  };
  // the 2 s status poll would leave the old state on screen for a moment
  const refreshStatus = () =>
    fetch("/api/status")
      .then((r) => r.json())
      .then((s) => useStore.getState().setStatus(s))
      .catch(() => {});

  const doStart = () =>
    act(async () => {
      localStorage.setItem(OPERATOR_KEY, operator);
      setLast(null);
      setNoteMsg("");
      await startRun(MANUAL_NAME, operator.trim() || "unknown", notes.trim());
      setNotes("");
      await refreshStatus();
    });

  const doStop = () =>
    act(async () => {
      setLast(await stopRun());
      await refreshStatus();
      fetchRuns()
        .then((r) => setRuns(r.runs))
        .catch(() => {});
    });

  const addNote = () => {
    const text = note.trim();
    if (!text) return;
    postRunNote(text)
      .then(() => {
        setNote("");
        setNoteMsg(`Noted at ${fmtTime(Date.now() / 1000)}: ${text.slice(0, 40)}`);
      })
      .catch((e) => setErr(String(e).replace(/^Error: /, "")));
  };

  return (
    <div className="rec-panel">
      {rec?.active ? (
        <>
          <div className="rec-live">
            <span className="rec-id">
              <span className="rec-dot" />
              Recording
            </span>
            <span className="rec-since">since {rec.t_start ? fmtDateTime(rec.t_start) : "—"}</span>
          </div>
          <div className="rec-timer">{new Date(elapsed * 1000).toISOString().slice(11, 19)}</div>
          {rec.auto && (
            <div className="sq-hint">Started when the sequence was armed. Stops by itself 10 s after the sequence ends.</div>
          )}
          <div style={{ display: "flex", gap: 6 }}>
            <input
              placeholder="Note at this moment…"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && addNote()}
            />
            <button className="btn" disabled={!note.trim()} onClick={addNote}>
              Add note
            </button>
          </div>
          {noteMsg && <div className="rec-note-msg">{noteMsg}</div>}
          <button className="btn rec-stop" onClick={doStop} disabled={busy}>
            <span className="sq" />
            Stop recording
          </button>
        </>
      ) : (
        <>
          {last && (
            <div className="rec-saved">
              <strong>Recording saved</strong>
              <span>
                {fmtDateTime(last.t_start)} → {last.t_stop ? fmtTime(last.t_stop) : "—"}
                {last.t_stop ? ` · ${fmtDuration(last.t_stop - last.t_start)}` : ""}
              </span>
              {onOpenRuns && (
                <button className="btn sm" onClick={onOpenRuns}>
                  Show in Runs
                </button>
              )}
            </div>
          )}
          <div className="sq-hint">Arming a sequence starts a recording by itself. Use this for anything else.</div>
          <label className="rec-field">
            <span>Operator</span>
            <input placeholder="optional" value={operator} onChange={(e) => setOperator(e.target.value)} />
          </label>
          <label className="rec-field">
            <span>Notes</span>
            <input
              placeholder="optional — what is being recorded"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && !busy && doStart()}
            />
          </label>
          <button className="btn rec-start" onClick={doStart} disabled={busy}>
            <span className="rdot" />
            Start recording
          </button>
        </>
      )}
      {err && <div className="err-text">{err}</div>}
    </div>
  );
}

export function RecorderModal({ onClose }: { onClose: () => void }) {
  const setView = useStore((s) => s.setView);
  // portalled to <body>: see ConnectionModal
  return createPortal(
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal rec-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-title">Data recording</div>
        <RecorderControls
          onOpenRuns={() => {
            setView("runs");
            onClose();
          }}
        />
        <div className="modal-actions">
          <button className="btn" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
