// API payload types, mirroring the tbctl-node REST/WS contracts.

export interface ChannelInfo {
  tag: string;
  /** P&ID / display name (e.g. PT-CC-01); "" = use the tag. */
  name?: string;
  hw: string;
  kind: "analog_in" | "thermocouple_k" | "valve" | "igniter" | "derived";
  unit?: string;
  rate_group?: string;
  rate_hz?: number;
  fail_safe?: string;
  bit?: number;
  active_level?: number;
  expr?: string;
}

/** Channels that produce values: physical inputs + calculated channels. */
export const isReadable = (c: ChannelInfo) =>
  c.kind === "analog_in" || c.kind === "thermocouple_k" || c.kind === "derived";

/** An abort condition that tripped: which channel, its value, and the limit it left. */
export type AbortCause = {
  tag?: string;
  value?: number;
  /** e.g. "max 28" */
  limit?: string;
  persist_ms?: number;
  /** abort set the limit belongs to, null for an always-active limit */
  set?: string | null;
  /** set instead of a limit when the node aborted for another reason (no confirmation in time) */
  text?: string;
};

/** One line for the operator, e.g. "Steady-Engine: pressure.chamber = 31.2 (max 28)". */
export const abortCauseText = (c: { [k: string]: unknown }) =>
  c.text ? String(c.text) : `${c.set ? `${c.set}: ` : ""}${c.tag} = ${c.value} (${c.limit})`;

/** The confirmation a running sequence is waiting for. */
export interface ConfirmStatus {
  /** 1-based number of the step that waits */
  step: number;
  text: string;
  timeout_s: number;
  waited_s: number;
}

const SEQ_ERROR_TEXT: Record<string, string> = {
  HB_TIMEOUT: "heartbeat from the node lost",
  HOST_ABORT: "abort commanded",
  BAD_TABLE: "sequence data invalid",
  IGNITER_GUARD: "igniter on too long",
  OVERRUN: "timing overrun",
};
/** Sequencer error code in plain words (the code itself if it is unknown). */
export const seqErrorText = (code: string) => SEQ_ERROR_TEXT[code] ?? code;

export interface NodeStatus {
  time: number;
  /** commit of the code the node runs (short hash), "unknown" if it cannot tell */
  version?: string;
  device: {
    connected: boolean;
    ip: string;
    sim: boolean;
    mode: "sim" | "usb" | "ethernet";
    error?: string | null;
  };
  sequencer: {
    state: string;
    error: string;
    cur_step: number;
    elapsed_ms: number;
    interp_version: number;
    redlines_armed?: boolean;
    /** named abort sets that are active right now, besides the always-active limits */
    abort_sets?: string[];
    abort_cause?: AbortCause | null;
    confirm?: ConfirmStatus | null;
  };
  acquisition: { running: boolean; scan_rate_hz: number; sample_count: number };
  recording: { active: boolean; run_id: string | null; t_start: number | null; auto?: boolean };
  control_enabled: boolean;
  checklist: { name: string; total: number; checked: number } | null;
  outputs: Record<string, string>;
  config: Record<string, unknown>;
}

export interface SeqStatusMsg {
  type: "seq_status";
  time: number;
  state: string;
  error: string;
  cur_step: number;
  elapsed_ms: number;
  step_count: number;
  crc16: number;
  dio_state: number;
  /** the host is watching the abort conditions of the loaded sequence */
  redlines_armed?: boolean;
  /** named abort sets that are active right now */
  abort_sets?: string[];
  /** the abort condition that stopped the last run, null after a manual abort */
  abort_cause?: AbortCause | null;
  /** set while the sequence waits for the operator to confirm a step */
  confirm?: ConfirmStatus | null;
}

export interface FrameMsg {
  type: "frame";
  t0: number;
  dt: number;
  t: number[];
  tags: string[];
  data: number[][];
}

export interface EventMsg {
  type: "event";
  event: string;
  time: number;
  [k: string]: unknown;
}

export interface EventRecord {
  time: number;
  iso?: string;
  event: string;
  [k: string]: unknown;
}

export type WsMsg = FrameMsg | SeqStatusMsg | EventMsg;

export interface PanelConfig {
  id: string;
  type:
    | "timeseries"
    | "value_table"
    | "valve_panel"
    | "sequence_panel"
    | "recorder_panel"
    | "raw_table"
    | "sim_panel"
    | "pid"
    | "checklist_panel"
    | "xy"
    | "readout";
  x: number;
  y: number;
  w: number;
  h: number;
  channels: string[];
  y_axis: {
    mode: "auto" | "manual";
    min: number | null;
    max: number | null;
    log?: boolean;
    label?: string | null;
  };
  pid?: string | null;
  title?: string | null;
  window_s?: number | null;
  show_legend?: boolean;
}

/** Run outcome, stored values as in hopper-test-lab. */
export type Outcome = "pass" | "anomaly" | "fail" | "void";

/** hopper-test-lab labels for the stored outcome values. */
export const OUTCOME_LABEL: Record<Outcome, string> = {
  pass: "Nominal",
  anomaly: "Off-nominal",
  fail: "Failed",
  void: "Invalid",
};

export interface RunMeta {
  run_id: string;
  name: string;
  operator: string;
  notes: string;
  t_start: number;
  t_stop: number | null;
  sample_counts: Record<string, number>;
  size_bytes?: number;
  tags?: string[];
  outcome?: Outcome | null;
  /** last sequence fired during the run, and its hopper-test-lab test type */
  sequence?: string;
  test_type?: "engine" | "igniter" | "cold_flow" | "";
  report_summary?: { total: number; passed: number; failed: number; skipped: number } | null;
}

export interface DashboardConfig {
  name: string;
  grid: { cols: number; row_height_px: number };
  panels: PanelConfig[];
}
