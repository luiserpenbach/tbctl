import { useEffect, useState } from "react";
import { resetSequence } from "../api";
import { useStore } from "../store";
import { abortCauseText, seqErrorText } from "../types";

const BOOT = Date.now();

// Unmissable strips under the status bar.
// 1. Live data lost: the numbers on screen are frozen, so say it across the
//    whole width, not only in a small indicator.
// 2. Sequencer in an abnormal state. ABORTING stays red while the abort
//    table runs; ABORTED and FAULT persist until the operator resets.
export function AlarmBanner() {
  const seq = useStore((s) => s.seqStatus);
  const status = useStore((s) => s.status);
  const wsConnected = useStore((s) => s.wsConnected);
  const lastSeqAt = useStore((s) => s.lastSeqStatusAt);
  // re-evaluate the data age every second
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const iv = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(iv);
  }, []);

  // 3 s of silence (and not while the page is still starting up)
  const silent = now - BOOT > 4000 && (!wsConnected || now - lastSeqAt > 3000);
  const deviceLost = !silent && status != null && !status.device.connected;

  const alarm = seq && ["ABORTING", "ABORTED", "FAULT"].includes(seq.state) ? seq : null;
  const cause = alarm ? (alarm.abort_cause ?? status?.sequencer.abort_cause ?? null) : null;
  const detail = !alarm
    ? ""
    : cause
      ? ` — ${abortCauseText(cause)}`
      : alarm.error !== "NONE"
        ? ` — ${seqErrorText(alarm.error)}`
        : "";

  return (
    <>
      {silent && (
        <div className="alarm-banner" role="alert">
          <span>No live data from the node — values on screen are not current</span>
        </div>
      )}
      {deviceLost && (
        <div className="alarm-banner" role="alert">
          <span>T7 not connected{status?.device.error ? ` — ${status.device.error}` : ""}</span>
        </div>
      )}
      {alarm && (
        <div className={`alarm-banner ${alarm.state === "ABORTING" ? "active" : ""}`} role="alert">
          <span>
            <b>{alarm.state}</b>
            {detail}
          </span>
          {alarm.state !== "ABORTING" && (
            <button className="btn" onClick={() => resetSequence().catch(() => {})}>
              Reset
            </button>
          )}
        </div>
      )}
    </>
  );
}
