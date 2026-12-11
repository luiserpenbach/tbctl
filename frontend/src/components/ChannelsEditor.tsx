import { useEffect, useMemo, useState } from "react";
import { fetchConnectors, post, saveConnectors } from "../api";

// Channel, calibration and connector editor. YAML stays the source of truth:
// this edits a local copy of /api/config/channels and POSTs the whole document
// back; the node validates, backs up, writes and hot-applies. Connectors
// (label on the electronics box -> T7 pin) are a separate lookup for people;
// a channel's `hw` pin is the only thing the node uses.

type Cal =
  | { kind: "linear"; gain: number; offset: number }
  | { kind: "polynomial"; coeffs: number[] }
  | { kind: "table"; x: number[]; y: number[] };

interface Chan {
  tag: string;
  name?: string;
  hw?: string;
  kind: "analog_in" | "thermocouple_k" | "valve" | "igniter" | "derived";
  unit?: string;
  range?: number;
  negative_ch?: string | null;
  cal?: Cal;
  rate_group?: string;
  average?: boolean;
  fail_safe?: string;
  open_state?: string;
  on_state?: string;
  max_on_ms?: number;
  expr?: string;
}

interface Config {
  // start-up connection and watchdog: not edited here, sent back untouched
  device: { ip: string; connection: string; watchdog_timeout_s: number; record_outputs?: boolean; mux80?: boolean };
  rate_groups: Record<string, { rate_hz: number }>;
  channels: Chan[];
}

interface ConnRow {
  label: string;
  pin: string;
}

const KIND_LABEL: Record<Chan["kind"], string> = {
  analog_in: "Analog input",
  thermocouple_k: "Thermocouple K",
  valve: "Valve",
  igniter: "Igniter",
  derived: "Calculated",
};

const MAX_COEFFS = 8;
const SUP = ["", "", "²", "³", "⁴", "⁵", "⁶", "⁷"];

const isAin = (pin: string) => /^AIN\d+$/.test(pin);
const isInput = (k: Chan["kind"]) => k === "analog_in" || k === "thermocouple_k";
const isOutput = (k: Chan["kind"]) => k === "valve" || k === "igniter";
/** Extended analog inputs (AIN16-127) only exist with a Mux80. */
const needsMux80 = (pin: string) => /^AIN\d+$/.test(pin) && Number(pin.slice(3)) > 15;
const PIN_RE = /^(AIN([0-9]|[1-9][0-9]|1[01][0-9]|12[0-7])|[FE]IO[0-7]|CIO[0-3]|DAC[01])$/;
const LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9 ._/-]{0,23}$/;

/** Short number for formulas: no trailing float noise. */
const num = (v: number) => String(+v.toPrecision(7));

/** "a + b" / "a − b" tail of a formula. */
const signed = (v: number) => (v < 0 ? `− ${num(-v)}` : `+ ${num(v)}`);

/** Server errors arrive as `url: 422 {"detail": ...}`; show only the reason. */
function errText(e: unknown): string {
  const s = String(e).replace(/^Error: /, "");
  const i = s.indexOf("{");
  if (i >= 0) {
    try {
      const d = JSON.parse(s.slice(i)).detail;
      if (typeof d === "string") return d;
      if (Array.isArray(d))
        return d.map((x) => (x.loc ? `${x.loc}: ${x.msg}` : String(x.msg ?? x))).join("\n");
    } catch {
      /* not JSON: fall through */
    }
  }
  return s;
}

function evalCal(cal: Cal | undefined, v: number): number {
  if (!cal) return v;
  if (cal.kind === "linear") return v * cal.gain + cal.offset;
  if (cal.kind === "polynomial") return cal.coeffs.reduce((acc, c, i) => acc + c * v ** i, 0);
  // table: linear interp
  const { x, y } = cal;
  if (v <= x[0]) return y[0];
  if (v >= x[x.length - 1]) return y[y.length - 1];
  for (let i = 1; i < x.length; i++) {
    if (v <= x[i]) {
      const f = (v - x[i - 1]) / (x[i] - x[i - 1] || 1);
      return y[i - 1] + f * (y[i] - y[i - 1]);
    }
  }
  return y[y.length - 1];
}

/** One line for the channel table. */
function calSummary(cal: Cal | undefined): string {
  if (!cal) return "";
  const line = (gain: number, offset: number) =>
    offset === 0 ? `${num(gain)} × V` : `${num(gain)} × V ${signed(offset)}`;
  if (cal.kind === "linear") return line(cal.gain, cal.offset);
  if (cal.kind === "polynomial")
    return cal.coeffs.length === 2
      ? line(cal.coeffs[1], cal.coeffs[0])
      : `polynomial, ${cal.coeffs.length} coefficients`;
  return `table, ${cal.x.length} points`;
}

/** Number field that tolerates half-typed input ("-", "1.") and commits valid numbers. */
function NumField({
  value,
  onChange,
  onBlur,
  width,
  ariaLabel,
}: {
  value: number;
  onChange: (v: number) => void;
  onBlur?: () => void;
  width?: number;
  ariaLabel?: string;
}) {
  const [text, setText] = useState(String(value));
  useEffect(() => {
    setText((t) => (parseFloat(t) === value ? t : String(value)));
  }, [value]);
  return (
    <input
      className="modal-input"
      inputMode="decimal"
      aria-label={ariaLabel}
      style={width ? { width, flex: "none" } : undefined}
      value={text}
      onChange={(e) => {
        const t = e.target.value.replace(",", ".");
        setText(t);
        const v = Number(t);
        if (t.trim() !== "" && Number.isFinite(v)) onChange(v);
      }}
      onBlur={() => {
        setText(String(value));
        onBlur?.();
      }}
    />
  );
}

function CalPreview({
  cal,
  range,
  raw,
  unit,
}: {
  cal: Cal | undefined;
  range: number;
  raw: number | null;
  unit: string;
}) {
  const pts = useMemo(() => {
    const n = 60;
    const out: [number, number][] = [];
    for (let i = 0; i <= n; i++) {
      const v = (i / n) * range;
      out.push([v, evalCal(cal, v)]);
    }
    return out;
  }, [cal, range]);
  const ys = pts.map((p) => p[1]);
  const yMin = Math.min(...ys);
  const yMax = Math.max(...ys);
  const W = 260;
  const H = 90;
  const sx = (v: number) => (v / range) * (W - 8) + 4;
  const sy = (e: number) => H - 4 - ((e - yMin) / (yMax - yMin || 1)) * (H - 8);
  const line = pts.map(([v, e]) => `${sx(v).toFixed(1)},${sy(e).toFixed(1)}`).join(" ");
  return (
    <div className="cal-preview">
      <svg width={W} height={H} style={{ background: "var(--bg)", borderRadius: 4 }}>
        <polyline points={line} fill="none" stroke="var(--accent)" strokeWidth="1.5" />
        {raw !== null && (
          <circle cx={sx(raw)} cy={sy(evalCal(cal, raw))} r="3.5" fill="var(--amber)" />
        )}
      </svg>
      <div className="sq-hint">
        0 to {range} V gives {num(+yMin.toFixed(3))} to {num(+yMax.toFixed(3))} {unit}
      </div>
      {raw !== null && (
        <div className="sq-hint warn">
          Now: {raw.toFixed(4)} V = {evalCal(cal, raw).toFixed(3)} {unit}
        </div>
      )}
    </div>
  );
}

/** Calibration block of the channel form (analog inputs). Same data model as channels.yaml. */
function CalEditor({
  cal,
  unit,
  range,
  raw,
  onChange,
}: {
  cal: Cal;
  unit: string;
  range: number;
  raw: number | null;
  onChange: (cal: Cal) => void;
}) {
  const u = unit || "unit";

  // switching type keeps the curve where the new type can express it
  const setKind = (kind: Cal["kind"]) => {
    if (kind === cal.kind) return;
    if (kind === "table") {
      const y = (v: number) => +evalCal(cal, v).toFixed(6);
      onChange({ kind, x: [0, range], y: [y(0), y(range)] });
      return;
    }
    // the current curve as a straight line, if it is one
    let line: { gain: number; offset: number } | null = null;
    if (cal.kind === "linear") line = { gain: cal.gain, offset: cal.offset };
    else if (cal.kind === "polynomial" && cal.coeffs.length <= 2)
      line = { gain: cal.coeffs[1] ?? 0, offset: cal.coeffs[0] };
    else if (cal.kind === "table" && cal.x.length === 2 && cal.x[1] !== cal.x[0]) {
      const gain = (cal.y[1] - cal.y[0]) / (cal.x[1] - cal.x[0]);
      line = { gain: +gain.toFixed(6), offset: +(cal.y[0] - gain * cal.x[0]).toFixed(6) };
    }
    if (kind === "linear") onChange({ kind, ...(line ?? { gain: 1, offset: 0 }) });
    else onChange({ kind, coeffs: line ? [line.offset, line.gain] : [0, 1] });
  };

  // Tare: shift the constant term so the present input voltage reads 0.
  const canZero = cal.kind !== "table" && raw !== null;
  const zero = () => {
    if (raw === null) return;
    if (cal.kind === "linear") {
      onChange({ ...cal, offset: +(0 - cal.gain * raw).toFixed(6) });
    } else if (cal.kind === "polynomial") {
      const rest = cal.coeffs.reduce((a, k, i) => (i === 0 ? a : a + k * raw ** i), 0);
      const coeffs = [...cal.coeffs];
      coeffs[0] = +(0 - rest).toFixed(6);
      onChange({ ...cal, coeffs });
    }
  };

  const tableOk =
    cal.kind !== "table" || cal.x.every((v, i) => i === 0 || v > cal.x[i - 1]);
  const sortTable = () => {
    if (cal.kind !== "table") return;
    const rows = cal.x.map((x, i) => [x, cal.y[i]] as const).sort((a, b) => a[0] - b[0]);
    if (rows.some((r, i) => r[0] !== cal.x[i]))
      onChange({ kind: "table", x: rows.map((r) => r[0]), y: rows.map((r) => r[1]) });
  };

  return (
    <div className="ch-group">
      <div className="ch-group-title">Calibration</div>
      <div className="cal-layout">
        <div className="cal-fields">
          <div className="seg wide" role="tablist" aria-label="Calibration type">
            {(["linear", "polynomial", "table"] as const).map((k) => (
              <button
                key={k}
                role="tab"
                aria-selected={cal.kind === k}
                className={cal.kind === k ? "sel" : ""}
                onClick={() => setKind(k)}
              >
                {k === "linear" ? "Linear" : k === "polynomial" ? "Polynomial" : "Table"}
              </button>
            ))}
          </div>

          {cal.kind === "linear" && (
            <>
              <div className="ch-grid">
                <label className="sq-field">
                  <span>Gain ({u} per V)</span>
                  <NumField value={cal.gain} onChange={(gain) => onChange({ ...cal, gain })} />
                </label>
                <label className="sq-field">
                  <span>Offset ({u})</span>
                  <NumField value={cal.offset} onChange={(offset) => onChange({ ...cal, offset })} />
                </label>
              </div>
              <div className="cal-formula">
                {u} = {num(cal.gain)} × V {signed(cal.offset)}
              </div>
            </>
          )}

          {cal.kind === "polynomial" && (
            <>
              <div className="cal-coeffs">
                {cal.coeffs.map((k, i) => (
                  <label className="sq-field" key={i}>
                    <span>c{i}</span>
                    <NumField
                      value={k}
                      width={92}
                      onChange={(v) =>
                        onChange({ ...cal, coeffs: cal.coeffs.map((o, j) => (j === i ? v : o)) })
                      }
                    />
                  </label>
                ))}
              </div>
              <div className="modal-row">
                <button
                  className="btn"
                  disabled={cal.coeffs.length >= MAX_COEFFS}
                  onClick={() => onChange({ ...cal, coeffs: [...cal.coeffs, 0] })}
                >
                  + c{cal.coeffs.length}
                </button>
                <button
                  className="btn"
                  disabled={cal.coeffs.length <= 1}
                  onClick={() => onChange({ ...cal, coeffs: cal.coeffs.slice(0, -1) })}
                >
                  Remove c{cal.coeffs.length - 1}
                </button>
              </div>
              <div className="cal-formula">
                {u} = {cal.coeffs.map((_, i) => (i === 0 ? "c0" : `c${i}·V${SUP[i]}`)).join(" + ")}
              </div>
            </>
          )}

          {cal.kind === "table" && (
            <>
              <table className="cal-table">
                <thead>
                  <tr>
                    <td>Volts</td>
                    <td>{u}</td>
                    <td />
                  </tr>
                </thead>
                <tbody>
                  {cal.x.map((x, i) => (
                    <tr key={i}>
                      <td>
                        <NumField
                          value={x}
                          ariaLabel={`Volts, point ${i + 1}`}
                          onBlur={sortTable}
                          onChange={(v) =>
                            onChange({ ...cal, x: cal.x.map((o, j) => (j === i ? v : o)) })
                          }
                        />
                      </td>
                      <td>
                        <NumField
                          value={cal.y[i]}
                          ariaLabel={`${u}, point ${i + 1}`}
                          onChange={(v) =>
                            onChange({ ...cal, y: cal.y.map((o, j) => (j === i ? v : o)) })
                          }
                        />
                      </td>
                      <td>
                        <button
                          className="panel-btn danger"
                          title={cal.x.length <= 2 ? "A table needs at least 2 points" : "Remove point"}
                          disabled={cal.x.length <= 2}
                          onClick={() =>
                            onChange({
                              ...cal,
                              x: cal.x.filter((_, j) => j !== i),
                              y: cal.y.filter((_, j) => j !== i),
                            })
                          }
                        >
                          <XIcon />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <div className="modal-row">
                <button
                  className="btn"
                  onClick={() => {
                    const last = cal.x[cal.x.length - 1];
                    onChange({
                      ...cal,
                      x: [...cal.x, +(last + 1).toFixed(6)],
                      y: [...cal.y, cal.y[cal.y.length - 1]],
                    });
                  }}
                >
                  + Point
                </button>
              </div>
              <div className={`sq-hint${tableOk ? "" : " warn"}`}>
                {tableOk
                  ? "Straight lines between points. Outside the table the first or last value is held."
                  : "Every row needs a different voltage, in rising order."}
              </div>
            </>
          )}
        </div>
        <CalPreview cal={cal} range={range} raw={raw} unit={u} />
      </div>

      <div className="modal-row">
        <button className="btn" onClick={zero} disabled={!canZero}>
          Zero at current reading
        </button>
        <span className="sq-hint">
          {cal.kind === "table"
            ? "Not available for a table."
            : raw === null
              ? "No live reading for this channel."
              : `Sets ${cal.kind === "linear" ? "the offset" : "c0"} so that the present input (${raw.toFixed(4)} V) reads 0 ${u}.`}
        </span>
      </div>
    </div>
  );
}

function XIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
      <path d="M6 6l12 12M18 6 6 18" />
    </svg>
  );
}

/** Connector picker: labelled pins of the right type, or any pin typed by hand. */
function PinPicker({
  kind,
  pin,
  connectors,
  usedBy,
  onChange,
}: {
  kind: Chan["kind"];
  pin: string;
  connectors: ConnRow[];
  usedBy: (pin: string) => string | null;
  onChange: (pin: string) => void;
}) {
  const wantAin = isInput(kind);
  const options = connectors.filter((c) => PIN_RE.test(c.pin) && isAin(c.pin) === wantAin);
  const labelled = options.some((o) => o.pin === pin);
  const [other, setOther] = useState(pin !== "" && !labelled);
  const manual = other || options.length === 0 || (pin !== "" && !labelled);
  const pinInput = (
    <input
      className="modal-input"
      placeholder={wantAin ? "e.g. AIN50" : "e.g. FIO0"}
      aria-label="T7 pin"
      value={pin}
      onChange={(e) => onChange(e.target.value.trim().toUpperCase())}
    />
  );
  if (options.length === 0) {
    return (
      <label className="sq-field">
        <span>T7 pin</span>
        {pinInput}
      </label>
    );
  }
  return (
    <>
      <label className="sq-field">
        <span>Connector</span>
        <select
          className="seq-select"
          value={manual ? "__other" : pin}
          onChange={(e) => {
            if (e.target.value === "__other") {
              setOther(true);
              onChange("");
            } else {
              setOther(false);
              onChange(e.target.value);
            }
          }}
        >
          {!manual && pin === "" && <option value="">Select…</option>}
          {options.map((o) => {
            const taken = usedBy(o.pin);
            return (
              <option key={o.label} value={o.pin} disabled={taken !== null && o.pin !== pin}>
                {o.label} · {o.pin}
                {taken !== null && o.pin !== pin ? ` (used by ${taken})` : ""}
              </option>
            );
          })}
          <option value="__other">Other pin…</option>
        </select>
      </label>
      {manual && (
        <label className="sq-field">
          <span>T7 pin</span>
          {pinInput}
        </label>
      )}
    </>
  );
}

function ChannelForm({
  chan,
  raw,
  connectors,
  others,
  rateGroups,
  onSave,
  onCancel,
}: {
  chan: Chan;
  raw: number | null;
  connectors: ConnRow[];
  others: Chan[];
  rateGroups: string[];
  onSave: (c: Chan) => void;
  onCancel: () => void;
}) {
  const [c, setC] = useState<Chan>(JSON.parse(JSON.stringify(chan)));
  const upd = (patch: Partial<Chan>) => setC({ ...c, ...patch });
  const input = isInput(c.kind);
  const output = isOutput(c.kind);

  const usedBy = (pin: string): string | null => {
    const o = others.find((x) => x.hw === pin || x.negative_ch === pin);
    return o ? o.name || o.tag : null;
  };

  const setKind = (kind: Chan["kind"]) => {
    const base: Chan = { tag: c.tag, name: c.name, hw: c.hw, kind };
    // a pin of the wrong type cannot stay (AIN for inputs, digital / DAC for outputs)
    if (c.hw && isAin(c.hw) !== isInput(kind)) base.hw = "";
    if (kind === "analog_in")
      Object.assign(base, { unit: "bar", range: 10.0, cal: { kind: "linear", gain: 1, offset: 0 }, rate_group: "default" });
    if (kind === "thermocouple_k") Object.assign(base, { unit: "degC", rate_group: "default" });
    if (kind === "valve") Object.assign(base, { fail_safe: "closed", open_state: "high" });
    if (kind === "igniter") Object.assign(base, { fail_safe: "off", on_state: "high", max_on_ms: 2000 });
    if (kind === "derived") {
      delete base.hw;
      Object.assign(base, { unit: "", expr: "" });
    }
    setC(base);
  };

  return (
    <div className="modal-overlay" onClick={onCancel}>
      <div className="modal ch-form" onClick={(e) => e.stopPropagation()}>
        <div className="modal-title">{chan.tag ? chan.name || chan.tag : "New channel"}</div>

        <div className="ch-group first">
          <div className="ch-group-title">Identity</div>
          <div className="ch-grid">
            <label className="sq-field" title="The name on the P&ID, e.g. OX-AV-11 or PT-CC-01. Shown on diagrams, valve buttons and in exports.">
              <span>Name</span>
              <input
                className="modal-input"
                placeholder="e.g. PT-CC-01"
                value={c.name ?? ""}
                onChange={(e) => upd({ name: e.target.value })}
              />
            </label>
            <label className="sq-field" title="Fixed ID used by sequences, dashboards and recordings. Lowercase with a dot, e.g. valve.ox_main.">
              <span>Tag</span>
              <input
                className="modal-input"
                placeholder="e.g. pressure.chamber"
                value={c.tag}
                onChange={(e) => upd({ tag: e.target.value })}
              />
            </label>
            <label className="sq-field">
              <span>Type</span>
              <select className="seq-select" value={c.kind} onChange={(e) => setKind(e.target.value as Chan["kind"])}>
                {(Object.keys(KIND_LABEL) as Chan["kind"][]).map((k) => (
                  <option key={k} value={k}>
                    {KIND_LABEL[k]}
                  </option>
                ))}
              </select>
            </label>
          </div>
        </div>

        {c.kind === "derived" && (
          <div className="ch-group">
            <div className="ch-group-title">Calculation</div>
            <div className="ch-grid">
              <label className="sq-field wide">
                <span>Expression</span>
                <input
                  className="modal-input"
                  placeholder="e.g. pressure.ox_manifold - pressure.chamber"
                  value={c.expr ?? ""}
                  onChange={(e) => upd({ expr: e.target.value })}
                />
              </label>
              <label className="sq-field">
                <span>Unit</span>
                <input className="modal-input" value={c.unit ?? ""} onChange={(e) => upd({ unit: e.target.value })} />
              </label>
            </div>
            <div className="sq-hint">
              Arithmetic over the tags of measured channels. Functions: abs sqrt log log10 exp min max.
            </div>
          </div>
        )}

        {input && (
          <div className="ch-group">
            <div className="ch-group-title">Input</div>
            <div className="ch-grid">
              <PinPicker
                key={c.kind}
                kind={c.kind}
                pin={c.hw ?? ""}
                connectors={connectors}
                usedBy={usedBy}
                onChange={(hw) => upd({ hw })}
              />
              <label className="sq-field">
                <span>Unit</span>
                {c.kind === "thermocouple_k" ? (
                  <select className="seq-select" value={c.unit ?? "degC"} onChange={(e) => upd({ unit: e.target.value })}>
                    <option>degC</option>
                    <option>K</option>
                    <option>degF</option>
                  </select>
                ) : (
                  <input className="modal-input" value={c.unit ?? ""} onChange={(e) => upd({ unit: e.target.value })} />
                )}
              </label>
              <label className="sq-field" title="How often the channel is sampled.">
                <span>Rate group</span>
                <select
                  className="seq-select"
                  value={c.rate_group ?? "default"}
                  onChange={(e) => upd({ rate_group: e.target.value })}
                >
                  {[...new Set([...rateGroups, c.rate_group ?? "default"])].map((g) => (
                    <option key={g}>{g}</option>
                  ))}
                </select>
              </label>
              <label className="sq-field" title="Input range of the T7, set before every stream start.">
                <span>Range</span>
                <select
                  className="seq-select"
                  value={c.range ?? (c.kind === "analog_in" ? 10 : 0.1)}
                  onChange={(e) => upd({ range: parseFloat(e.target.value) })}
                >
                  {[10, 1, 0.1, 0.01].map((r) => (
                    <option key={r} value={r}>
                      ±{r} V
                    </option>
                  ))}
                </select>
              </label>
              <label
                className="sq-field"
                title="Negative input of a differential pair (AIN0/AIN1 …, Mux80 AIN48/AIN56 …). Empty = measured against ground."
              >
                <span>Negative pin (differential only)</span>
                <input
                  className="modal-input"
                  placeholder="empty = single-ended"
                  value={c.negative_ch ?? ""}
                  onChange={(e) => upd({ negative_ch: e.target.value.trim() ? e.target.value.trim().toUpperCase() : null })}
                />
              </label>
            </div>
            <label
              className="sq-check"
              title="Records the mean of all stream scans in each sample period. The stream then runs at up to 1 kHz. At 50 Hz this cancels mains hum and lowers noise, for about 10 ms extra delay."
            >
              <input type="checkbox" checked={c.average ?? false} onChange={(e) => upd({ average: e.target.checked })} />
              Average over each sample period (less noise, about 10 ms delay)
            </label>
          </div>
        )}

        {c.kind === "analog_in" && c.cal && (
          <CalEditor
            cal={c.cal}
            unit={c.unit ?? ""}
            range={c.range ?? 10}
            raw={raw}
            onChange={(cal) => upd({ cal })}
          />
        )}

        {output && (
          <div className="ch-group">
            <div className="ch-group-title">Output behaviour</div>
            <div className="ch-grid">
              <PinPicker
                key={c.kind}
                kind={c.kind}
                pin={c.hw ?? ""}
                connectors={connectors}
                usedBy={usedBy}
                onChange={(hw) => upd({ hw })}
              />
              {c.kind === "valve" && (
                <>
                  <label className="sq-field" title="The state the valve is driven to on abort, watchdog trip and at start-up.">
                    <span>Fail-safe state</span>
                    <select className="seq-select" value={c.fail_safe} onChange={(e) => upd({ fail_safe: e.target.value })}>
                      <option>closed</option>
                      <option>open</option>
                    </select>
                  </label>
                  <label className="sq-field" title="Electrical level of the pin that opens the valve.">
                    <span>Open when pin is</span>
                    <select className="seq-select" value={c.open_state} onChange={(e) => upd({ open_state: e.target.value })}>
                      <option>high</option>
                      <option>low</option>
                    </select>
                  </label>
                </>
              )}
              {c.kind === "igniter" && (
                <>
                  <label className="sq-field" title="The device switches the igniter off after this time, whatever the sequence says.">
                    <span>Longest on time (ms)</span>
                    <input
                      className="modal-input"
                      inputMode="numeric"
                      value={c.max_on_ms ?? ""}
                      onChange={(e) => upd({ max_on_ms: parseInt(e.target.value) || 0 })}
                    />
                  </label>
                  <label className="sq-field" title="Electrical level of the pin that switches the igniter on.">
                    <span>On when pin is</span>
                    <select className="seq-select" value={c.on_state} onChange={(e) => upd({ on_state: e.target.value })}>
                      <option>high</option>
                      <option>low</option>
                    </select>
                  </label>
                </>
              )}
            </div>
            {c.kind === "igniter" && <div className="sq-hint">Fail-safe state: off.</div>}
          </div>
        )}

        <div className="modal-actions">
          <button className="btn" onClick={onCancel}>
            Cancel
          </button>
          <button className="btn active" onClick={() => onSave(c)}>
            Done
          </button>
        </div>
      </div>
    </div>
  );
}

/** First reason the connector table cannot be saved, or null. */
function connectorProblem(rows: ConnRow[], mux80: boolean): string | null {
  const labels = new Set<string>();
  const pins = new Set<string>();
  for (const r of rows) {
    if (!r.label.trim() || !r.pin) return "Every row needs a label and a pin.";
    if (!LABEL_RE.test(r.label))
      return `"${r.label}": up to 24 letters, digits, spaces and . _ / - only.`;
    if (!PIN_RE.test(r.pin))
      return `"${r.pin}" is not a T7 pin (AIN0-127, FIO0-7, EIO0-7, CIO0-3, DAC0-1).`;
    if (!mux80 && needsMux80(r.pin))
      return `${r.pin} needs a Mux80. This device is set up without one (mux80 in channels.yaml).`;
    if (labels.has(r.label)) return `Label ${r.label} is there twice.`;
    if (pins.has(r.pin)) return `Pin ${r.pin} has two labels.`;
    labels.add(r.label);
    pins.add(r.pin);
  }
  return null;
}

export function ChannelsEditor() {
  const [tab, setTab] = useState<"channels" | "connectors">("channels");
  const [cfg, setCfg] = useState<Config | null>(null);
  const [dirty, setDirty] = useState(false);
  const [editing, setEditing] = useState<Chan | null>(null);
  const [raws, setRaws] = useState<Record<string, number>>({});
  // node-side engineering value; null when it cannot be converted (open TC)
  const [values, setValues] = useState<Record<string, number | null>>({});
  const [msg, setMsg] = useState("");
  const [conns, setConns] = useState<ConnRow[]>([]);
  const [connDirty, setConnDirty] = useState(false);
  const [connMsg, setConnMsg] = useState("");

  useEffect(() => {
    fetch("/api/config/channels")
      .then((r) => r.json())
      .then((d) => setCfg(d.config))
      .catch((e) => setMsg(String(e)));
    fetchConnectors()
      .then((d) => setConns(Object.entries(d.connectors).map(([label, pin]) => ({ label, pin }))))
      .catch((e) => setConnMsg(errText(e)));
    const iv = setInterval(() => {
      fetch("/api/raw")
        .then((r) => r.json())
        .then((d) => {
          const m: Record<string, number> = {};
          const v: Record<string, number | null> = {};
          for (const row of d.channels) {
            if (row.raw !== null) m[row.tag] = row.raw;
            v[row.tag] = row.value;
          }
          setRaws(m);
          setValues(v);
        })
        .catch(() => {});
    }, 700);
    return () => clearInterval(iv);
  }, []);

  const labelOf = useMemo(() => {
    const m: Record<string, string> = {};
    for (const r of conns) if (r.pin && r.label && !(r.pin in m)) m[r.pin] = r.label;
    return m;
  }, [conns]);

  if (!cfg) return <div className="placeholder">{msg || "Loading…"}</div>;

  const applyChan = (orig: Chan | null, updated: Chan) => {
    const channels = orig
      ? cfg.channels.map((c) => (c === orig ? updated : c))
      : [...cfg.channels, updated];
    setCfg({ ...cfg, channels });
    setDirty(true);
    setEditing(null);
  };

  const save = async () => {
    setMsg("Saving…");
    try {
      await post("/api/config/channels", cfg);
      setMsg("Saved. The data stream was restarted.");
      setDirty(false);
    } catch (e) {
      setMsg(errText(e));
    }
  };

  const connProblem = connectorProblem(conns, cfg?.device.mux80 ?? false);
  const updConn = (i: number, patch: Partial<ConnRow>) => {
    setConns(conns.map((r, j) => (j === i ? { ...r, ...patch } : r)));
    setConnDirty(true);
  };
  const saveConns = async () => {
    setConnMsg("Saving…");
    try {
      await saveConnectors(Object.fromEntries(conns.map((r) => [r.label, r.pin])));
      setConnMsg("Saved.");
      setConnDirty(false);
    } catch (e) {
      setConnMsg(errText(e));
    }
  };
  const pinUser = (pin: string): string => {
    const c = cfg.channels.find((x) => x.hw === pin);
    if (c) return c.name ? `${c.name} · ${c.tag}` : c.tag;
    const n = cfg.channels.find((x) => x.negative_ch === pin);
    return n ? `${n.name || n.tag} (negative pin)` : "";
  };

  const liveText = (c: Chan): string => {
    if (c.kind === "thermocouple_k") {
      // no cal to preview: the node converts (cold junction, Type-K)
      const v = values[c.tag];
      if (typeof v === "number") return v.toFixed(2);
      return raws[c.tag] !== undefined ? "out of range" : "–";
    }
    return raws[c.tag] !== undefined ? evalCal(c.cal, raws[c.tag]).toFixed(2) : "–";
  };

  const setup = (c: Chan): string => {
    if (c.kind === "derived") return c.expr ?? "";
    if (c.kind === "valve") return `fail-safe ${c.fail_safe}`;
    if (c.kind === "igniter") return `fail-safe ${c.fail_safe}, max ${c.max_on_ms} ms`;
    return calSummary(c.cal);
  };

  return (
    <div className="editor-page">
      <div className="editor-head">
        <span className="modal-title">Channels</span>
      </div>
      <div className="sq-tabs" role="tablist" style={{ marginTop: 0 }}>
        {(
          [
            ["channels", "Channels", cfg.channels.length, dirty],
            ["connectors", "Connectors", conns.length, connDirty],
          ] as const
        ).map(([id, label, count, unsaved]) => (
          <button
            key={id}
            role="tab"
            aria-selected={tab === id}
            className={`sq-tab${tab === id ? " active" : ""}`}
            onClick={() => setTab(id)}
          >
            {label}
            <span className="sq-tab-count">{count}</span>
            {unsaved && <span className="ch-unsaved-dot" title="Unsaved changes" />}
          </button>
        ))}
      </div>

      {tab === "channels" && (
        <div className="sq-panel" style={{ paddingTop: 0 }}>
          <div className="sq-panel-head">
            <span className="sq-hint">Saving restarts the data stream.</span>
            {dirty && (
              <span className="chip warn">
                <span className="dot" />
                Unsaved changes
              </span>
            )}
            <button
              className="btn sq-add"
              onClick={() =>
                setEditing({ tag: "", hw: "", kind: "analog_in", unit: "bar", range: 10, cal: { kind: "linear", gain: 1, offset: 0 }, rate_group: "default" })
              }
            >
              + Channel
            </button>
            <button className="btn active" disabled={!dirty} onClick={save}>
              Save and apply
            </button>
          </div>
          {msg && <div className="ch-msg">{msg}</div>}
          <table className="value-table">
            <thead>
              <tr>
                <td>Name</td>
                <td>Tag</td>
                <td>Connector</td>
                <td>Type</td>
                <td>Setup</td>
                <td style={{ textAlign: "right" }}>Live</td>
                <td />
                <td />
              </tr>
            </thead>
            <tbody>
              {cfg.channels.map((c) => (
                <tr key={c.tag + c.hw}>
                  <td style={{ fontWeight: 600, whiteSpace: "nowrap", color: c.name ? "var(--text)" : "var(--text-faint)" }}>{c.name || "–"}</td>
                  <td className="tag" style={{ color: "var(--text-dim)" }}>{c.tag}</td>
                  <td style={{ whiteSpace: "nowrap" }}>
                    {c.kind === "derived" ? (
                      <span style={{ color: "var(--text-faint)" }}>–</span>
                    ) : (
                      <>
                        <span style={{ color: labelOf[c.hw ?? ""] ? "var(--text)" : "var(--text-faint)" }}>
                          {labelOf[c.hw ?? ""] ?? "–"}
                        </span>
                        <span className="ch-pin">{c.hw}</span>
                      </>
                    )}
                  </td>
                  <td style={{ whiteSpace: "nowrap" }}>{KIND_LABEL[c.kind]}</td>
                  <td style={{ fontSize: 12, color: "var(--text-dim)" }}>{setup(c)}</td>
                  <td className="val">{liveText(c)}</td>
                  <td className="unit">{isOutput(c.kind) ? "" : c.unit}</td>
                  <td style={{ whiteSpace: "nowrap", textAlign: "right" }}>
                    <button className="panel-btn" title="Edit channel" onClick={() => setEditing(c)}>
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" /><circle cx="12" cy="12" r="3" /></svg>
                    </button>
                    <button
                      className="panel-btn danger"
                      title="Delete channel"
                      onClick={() => {
                        setCfg({ ...cfg, channels: cfg.channels.filter((x) => x !== c) });
                        setDirty(true);
                      }}
                    >
                      <XIcon />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {tab === "connectors" && (
        <div className="sq-panel" style={{ paddingTop: 0 }}>
          <div className="sq-panel-head">
            <span className="sq-hint">The label on the electronics box and the T7 pin behind it.</span>
            {connDirty && (
              <span className="chip warn">
                <span className="dot" />
                Unsaved changes
              </span>
            )}
            <button
              className="btn sq-add"
              onClick={() => {
                setConns([...conns, { label: "", pin: "" }]);
                setConnDirty(true);
              }}
            >
              + Connector
            </button>
            <button className="btn active" disabled={!connDirty || connProblem !== null} onClick={saveConns}>
              Save
            </button>
          </div>
          {connDirty && connProblem ? (
            <div className="ch-msg">{connProblem}</div>
          ) : (
            connMsg && <div className="ch-msg">{connMsg}</div>
          )}
          {conns.length === 0 ? (
            <div className="sq-none">No connectors yet. Channels can still be set up by pin.</div>
          ) : (
            <table className="value-table ch-conn-table">
              <thead>
                <tr>
                  <td>Label</td>
                  <td>Pin</td>
                  <td>Used by</td>
                  <td />
                </tr>
              </thead>
              <tbody>
                {conns.map((r, i) => (
                  <tr key={i}>
                    <td>
                      <input
                        className="modal-input"
                        aria-label="Connector label"
                        placeholder="e.g. SEN-A3"
                        maxLength={24}
                        autoFocus={r.label === "" && r.pin === "" && i === conns.length - 1}
                        value={r.label}
                        onChange={(e) => updConn(i, { label: e.target.value })}
                      />
                    </td>
                    <td>
                      <input
                        className="modal-input"
                        aria-label="T7 pin"
                        placeholder="e.g. AIN50"
                        value={r.pin}
                        onChange={(e) => updConn(i, { pin: e.target.value.trim().toUpperCase() })}
                      />
                    </td>
                    <td style={{ color: "var(--text-dim)", whiteSpace: "nowrap" }}>
                      {pinUser(r.pin) || <span style={{ color: "var(--text-faint)" }}>–</span>}
                    </td>
                    <td style={{ textAlign: "right" }}>
                      <button
                        className="panel-btn danger"
                        title="Delete connector"
                        onClick={() => {
                          setConns(conns.filter((_, j) => j !== i));
                          setConnDirty(true);
                        }}
                      >
                        <XIcon />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      {editing && (
        <ChannelForm
          chan={editing}
          raw={raws[editing.tag] ?? null}
          connectors={conns}
          others={cfg.channels.filter((x) => x !== editing)}
          rateGroups={Object.keys(cfg.rate_groups)}
          onSave={(u) => applyChan(cfg.channels.includes(editing) ? editing : null, u)}
          onCancel={() => setEditing(null)}
        />
      )}
    </div>
  );
}
