// Node events in the operator's words. The raw event name and fields stay
// available as the row's tooltip.
import { abortCauseText, seqErrorText } from "./types";

type Ev = { event: string; [k: string]: unknown };

export function eventText(e: Ev): string {
  const s = (k: string) => (e[k] == null ? "" : String(e[k]));
  switch (e.event) {
    case "control_mode":
      return e.enabled ? "Control switched on" : "Control switched off";
    case "manual_actuation":
      return `${s("tag")} → ${s("state")}`;
    case "seq_loaded":
      return `Sequence ${s("sequence")} loaded`;
    case "seq_armed":
      return `Sequence ${s("sequence")} armed`;
    case "seq_fired":
      return `Sequence ${s("sequence")} started`;
    case "seq_abort_commanded":
      return "Abort commanded";
    case "seq_reset":
      return "Sequence reset";
    case "seq_terminal": {
      if (e.state === "DONE") return "Sequence finished";
      const why = e.error && e.error !== "NONE" ? ` (${seqErrorText(s("error"))})` : "";
      return `Sequence ${s("state").toLowerCase()}${why}`;
    }
    case "seq_load_failed":
      return `Loading ${s("sequence")} failed (${seqErrorText(s("error"))})`;
    case "seq_verify_failed":
      return `T7 copy of ${s("sequence")} differs, load again`;
    case "redline_tripped":
      return `Abort condition ${abortCauseText(e)}`;
    case "abort_set_changed":
      return `Abort set ${s("set")} ${e.active ? "active" : "off"}`;
    case "confirm_requested":
      return `Waiting for confirmation: ${s("text")}`;
    case "seq_confirmed":
      return `Confirmed: ${s("text")}${e.waited_s != null ? ` (after ${Number(e.waited_s).toFixed(1)} s)` : ""}`;
    case "confirm_timeout":
      return `No confirmation within ${s("timeout_s")} s: ${s("text")}`;
    case "run_started":
      return e.auto ? `Recording started automatically (${s("name")})` : `Recording ${s("name")} started`;
    case "run_stopped":
      return e.auto ? "Recording stopped automatically" : "Recording stopped";
    case "auto_record_failed":
      return `Recording could not start: ${s("error")}`;
    case "note":
      return `Note: ${s("text")}`;
    case "checklist_item":
      return `Checklist ${s("progress")}: ${s("item")}${e.checked ? "" : " (unchecked)"}`;
    case "connection_switched":
      return `Connection: ${s("mode")}${e.ip && e.mode === "ethernet" ? ` ${s("ip")}` : ""}`;
    case "stream_restart":
      return `Data stream restarted (gap ${s("gap_s")} s)`;
    case "outputs_restored":
      return "Outputs restored after T7 reset";
    case "lua_not_running":
      return "T7 script is not running";
    default:
      return e.event.replace(/_/g, " ");
  }
}

/** Raw name and fields, for the tooltip. */
export function eventDetail(e: Ev): string {
  const extra = Object.entries(e)
    .filter(([k]) => !["time", "iso", "event", "type"].includes(k))
    .map(([k, v]) => `${k}=${typeof v === "object" ? JSON.stringify(v) : String(v)}`)
    .join(" ");
  return extra ? `${e.event} ${extra}` : e.event;
}
