import { useState } from "react";
import { setManualValve } from "../../api";
import { isConfirmClick, useHint } from "../../confirm";
import { useStore } from "../../store";

// One button per output. The button IS the state: green = open (amber = an
// igniter that is on), neutral = closed. Ctrl+click switches it. Buttons are
// only live when control mode is enabled AND the sequencer is IDLE (§8); the
// node enforces the same rule server-side.
/** Why manual switching is off right now. Shared with the control diagram. */
export function LockNote({ controlEnabled, seqState }: { controlEnabled: boolean; seqState: string }) {
  return (
    <div className="panel-foot">
      <svg className="lock" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
        <rect x="5" y="11" width="14" height="9" rx="2" />
        <path d="M8 11V8a4 4 0 0 1 8 0v3" />
      </svg>
      {controlEnabled ? `Locked: sequence is ${seqState}` : "Locked: Control is off"}
    </div>
  );
}

export function ValvePanel() {
  const status = useStore((s) => s.status);
  const seq = useStore((s) => s.seqStatus);
  const channels = useStore((s) => s.channels);
  const [err, setErr] = useState("");
  const [hint, setHint] = useHint();
  const outputs = channels.filter((c) => c.kind === "valve" || c.kind === "igniter");

  if (!status) return <div className="placeholder">waiting for status…</div>;

  const seqState = seq?.state ?? status.sequencer.state;
  const canActuate = status.control_enabled && seqState === "IDLE";

  // prefer the 10 Hz WS dio_state over the 2 s status poll
  const isActive = (c: (typeof outputs)[number]): boolean | null => {
    if (seq && c.bit !== undefined && c.active_level !== undefined)
      return ((seq.dio_state >> c.bit) & 1) === c.active_level;
    const s = status.outputs[c.tag];
    return s === undefined ? null : s === "open" || s === "on";
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%" }}>
      <div className="valve-grid" style={{ flex: 1, overflowY: "auto" }}>
        {outputs.map((c) => {
          const active = isActive(c);
          const isValve = c.kind === "valve";
          const state = active === null ? "—" : isValve ? (active ? "open" : "closed") : active ? "on" : "off";
          const action = isValve ? (active ? "close" : "open") : active ? "off" : "on";
          const label = c.name || c.tag.split(".").slice(1).join(".") || c.tag;
          return (
            <button
              key={c.tag}
              type="button"
              className={`valve-btn ${active ? (isValve ? "open" : "on") : ""}`}
              disabled={!canActuate}
              title={`${c.tag} · ${c.hw} — Ctrl+click to ${isValve ? action : `switch ${action}`}`}
              onClick={(ev) => {
                if (!isConfirmClick(ev)) {
                  setHint(`Hold Ctrl and click to ${isValve ? action : `switch ${action}`} ${label}`);
                  return;
                }
                setErr("");
                setHint("");
                setManualValve(c.tag, action).catch((e) => setErr(String(e).replace(/^Error: /, "")));
              }}
            >
              <span className="name">{label}</span>
              <span className="state">{state}</span>
            </button>
          );
        })}
      </div>
      {canActuate ? (
        hint && (
          <div className="panel-foot">
            <span className="foot-hint">{hint}</span>
          </div>
        )
      ) : (
        <LockNote controlEnabled={status.control_enabled} seqState={seqState} />
      )}
      {err && <div className="err-text" style={{ padding: "0 12px 6px" }}>{err}</div>}
    </div>
  );
}
