import { Fragment, useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import type { BoundCfg, SequenceConfig, SequenceInfo, TimelineData, ValidateOk } from "../api";
import { fetchSequenceConfig, fetchSequences, saveSequence, validateSequence } from "../api";
import { useStore } from "../store";
import { isReadable, type ChannelInfo } from "../types";

// Sequence editor (roadmap phase 12). YAML stays the source of truth: this
// edits a local copy of a sequence and POSTs the whole document back; the
// node validates + compiles, backs up, writes. The timeline preview renders
// the *compiled* table (carry-forward full-state words) — what you see is
// literally what fires.

const num = (s: string): number | undefined => (s === "" ? undefined : parseFloat(s) || 0);

function shortTag(tag: string): string {
  const i = tag.indexOf(".");
  return i >= 0 ? tag.slice(i + 1) : tag;
}

// ------------------------------------------------------------------ step list
// Action steps separated by wait steps. This is only a view: the document
// keeps absolute step times ({t, set}). A wait is the gap to the step before
// it, and changing a wait shifts every later step by the difference, so the
// YAML, the compiler and the device table are untouched by this editor.

const MIN_GAP_S = 0.002; // config/models.py MIN_STEP_SPACING_S
const MAX_STEPS = 100; // config/models.py MAX_STEPS
// A new action has no component yet. It is kept under this key until one is
// picked; the node rejects it ("not an output channel"), so it cannot be saved.
const UNSET = "";
const r3 = (v: number) => Math.round(v * 1000) / 1000;

type Step = SequenceConfig["steps"][number];
type Vars = Record<string, number>; // seconds

// Variables. A step with `wait: name` sits exactly that variable's time after
// the step before it. The document still keeps resolved times, so after any
// change the times are rebuilt from the waits: variable waits take the
// variable's value, all other waits stay as they are.
const VAR_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_]{0,31}$/;
function applyVars(list: Step[], vars: Vars): Step[] {
  let prevOld = 0;
  let prevNew = 0;
  return list.map((s) => {
    const old = s.t - prevOld;
    prevOld = s.t;
    prevNew = r3(prevNew + (s.wait != null && s.wait in vars ? vars[s.wait] : old));
    return prevNew === s.t ? s : { ...s, t: prevNew };
  });
}
const withoutWait = (s: Step): Step => {
  const { wait: _w, ...rest } = s;
  return rest;
};
// rename (to = new name) or remove (to = null) a variable in the steps
const retarget = (list: Step[], from: string, to: string | null): Step[] =>
  list.map((s) => (s.wait !== from ? s : to == null ? withoutWait(s) : { ...s, wait: to }));

function VarRow({
  name,
  ms,
  uses,
  taken,
  onRename,
  onValue,
  onRemove,
}: {
  name: string;
  ms: number;
  uses: number;
  taken: (n: string) => boolean;
  onRename: (n: string) => void;
  onValue: (ms: number) => void;
  onRemove: () => void;
}) {
  const [text, setText] = useState(name);
  useEffect(() => setText(name), [name]);
  const bad = text !== name && (!VAR_NAME_RE.test(text) || taken(text));
  const commit = () => {
    if (text === name) return;
    if (bad) setText(name);
    else onRename(text);
  };
  return (
    <tr>
      <td>
        <input
          className={`modal-input var-name${bad ? " bad" : ""}`}
          value={text}
          spellCheck={false}
          aria-label="Variable name"
          title="Letters, digits and _ ; starts with a letter"
          onChange={(e) => setText(e.target.value.replace(/\s+/g, "_"))}
          onBlur={commit}
          onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
        />
      </td>
      <td className="var-val">
        <WaitInput ms={ms} onCommit={onValue} />
        <span>ms</span>
      </td>
      <td className="var-uses">{uses === 0 ? "not used yet" : `${uses} wait${uses > 1 ? "s" : ""}`}</td>
      <td className="var-x">
        <button
          className="panel-btn danger"
          title={uses ? "Delete (the waits keep their current time)" : "Delete"}
          onClick={onRemove}
        >
          <IcoX />
        </button>
      </td>
    </tr>
  );
}

function VariablesTable({
  vars,
  uses,
  onChange,
  onRename,
  onRemove,
}: {
  vars: Vars;
  uses: (name: string) => number;
  onChange: (vars: Vars) => void;
  onRename: (from: string, to: string) => void;
  onRemove: (name: string) => void;
}) {
  const names = Object.keys(vars);
  if (names.length === 0) return null;
  return (
    <table className="var-table">
      <tbody>
        {names.map((n) => (
          <VarRow
            key={n}
            name={n}
            ms={Math.round(vars[n] * 1000)}
            uses={uses(n)}
            taken={(x) => x in vars}
            onRename={(to) => onRename(n, to)}
            onValue={(ms) => onChange({ ...vars, [n]: ms / 1000 })}
            onRemove={() => onRemove(n)}
          />
        ))}
      </tbody>
    </table>
  );
}

const activeWord = (o?: ChannelInfo) => (o?.kind === "igniter" ? "on" : "open");
const idleWord = (o?: ChannelInfo) => (o?.kind === "igniter" ? "off" : "close");
const cap = (w: string) => w.charAt(0).toUpperCase() + w.slice(1);

const ico = {
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.8,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
};
const IcoPlus = () => (
  <svg {...ico}>
    <path d="M12 5v14M5 12h14" />
  </svg>
);
const IcoUp = () => (
  <svg {...ico}>
    <path d="M12 19V5M6 11l6-6 6 6" />
  </svg>
);
const IcoDown = () => (
  <svg {...ico}>
    <path d="M12 5v14M6 13l6 6 6-6" />
  </svg>
);
const IcoCopy = () => (
  <svg {...ico}>
    <rect x="9" y="9" width="11" height="11" rx="2" />
    <path d="M5 15V6a2 2 0 0 1 2-2h9" />
  </svg>
);
const IcoX = () => (
  <svg {...ico}>
    <path d="M6 6l12 12M18 6L6 18" />
  </svg>
);
const IcoCheck = () => (
  <svg {...ico}>
    <circle cx="12" cy="12" r="8.5" />
    <path d="M8.5 12.2l2.4 2.4 4.6-5" />
  </svg>
);
const IcoClock = () => (
  <svg {...ico}>
    <circle cx="12" cy="12" r="8.5" />
    <path d="M12 7.5V12l3 2" />
  </svg>
);

// Wait in whole milliseconds. While focused the field shows what is typed;
// on leaving it shows the stored value again, so "03." reads back as 3.
// `required`: a wait of 0 shows as an empty field that still has to be filled.
function WaitInput({
  ms,
  required,
  label = "Wait in milliseconds",
  onCommit,
}: {
  ms: number;
  required?: boolean;
  label?: string;
  onCommit: (ms: number) => void;
}) {
  const [text, setText] = useState<string | null>(null); // null = not being edited
  const shown = required && ms === 0 ? "" : String(ms);
  return (
    <input
      type="number"
      step="100"
      min="0"
      placeholder="?"
      aria-label={label}
      value={text ?? shown}
      onFocus={() => setText(shown)}
      onChange={(e) => {
        setText(e.target.value);
        const v = parseFloat(e.target.value);
        if (Number.isFinite(v) && v >= 0) onCommit(Math.round(v));
      }}
      onBlur={(e) => {
        // React leaves a number field alone when the number is unchanged ("03" vs 3),
        // so write the stored value back by hand
        e.target.value = shown;
        setText(null);
      }}
      onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
    />
  );
}

function StepList({
  steps,
  outputs,
  sets,
  vars = {},
  onChange: emit,
}: {
  steps: Step[];
  outputs: ChannelInfo[];
  /** names of the abort sets a step may activate; undefined = not offered */
  sets?: string[];
  /** sequence variables (seconds) a wait can use */
  vars?: Vars;
  onChange: (steps: Step[]) => void;
}) {
  // every change goes through here, so variable waits always hold their value
  const onChange = (list: Step[]) => emit(applyVars(list, vars));
  const varNames = Object.keys(vars);
  const bindWait = (i: number, name: string) =>
    onChange(steps.map((s, j) => (j !== i ? s : name ? { ...s, wait: name } : withoutWait(s))));
  const byTag = useMemo(() => new Map(outputs.map((o) => [o.tag, o])), [outputs]);
  const optLabel = (o: ChannelInfo) => (o.name ? `${o.name}  (${shortTag(o.tag)})` : shortTag(o.tag));

  const gap = (i: number) => r3(steps[i].t - (i > 0 ? steps[i - 1].t : 0));
  const shiftFrom = (list: Step[], i: number, d: number) =>
    list.map((s, j) => (j >= i ? { ...s, t: r3(Math.max(0, s.t + d)) } : s));

  const setGap = (i: number, v: number) => onChange(shiftFrom(steps, i, Math.max(0, v) - gap(i)));
  // new action step after step i (-1 = at the start). It starts without a
  // wait (same time as step i), shown as an empty field: the operator has to
  // enter one, and the node rejects the sequence until then.
  const addAfter = (i: number, body: Omit<Step, "t"> = { set: { [UNSET]: "open" } }) => {
    const next = [...steps];
    next.splice(i + 1, 0, { ...body, t: i >= 0 ? steps[i].t : 0 });
    onChange(next);
  };
  // removing a step removes its wait with it: later steps move forward by
  // that wait (for the first step, by the wait that followed it)
  const removeStep = (i: number) => {
    const d = i === 0 ? (steps.length > 1 ? steps[1].t - steps[0].t : 0) : gap(i);
    onChange(shiftFrom(steps, i + 1, -d).filter((_, j) => j !== i));
  };
  // removing a wait pulls the later steps forward; two steps without a wait
  // between them happen at the same time, so they become one step
  const dropWait = (i: number) => {
    const moved = shiftFrom(steps, i, -gap(i)).map((s, j) => (j === i ? withoutWait(s) : s));
    if (i === 0) return onChange(moved);
    moved[i - 1] = {
      ...moved[i - 1],
      set: { ...moved[i - 1].set, ...moved[i].set },
      abort_sets: { ...moved[i - 1].abort_sets, ...moved[i].abort_sets },
    };
    moved.splice(i, 1);
    onChange(moved);
  };
  const move = (i: number, d: number) => {
    const j = i + d;
    if (j < 0 || j >= steps.length) return;
    const next = steps.map((s) => ({ ...s }));
    // the step bodies swap; the waits (and their variables) stay in place
    const body = (from: Step, at: Step): Step => ({
      ...withoutWait(from),
      t: at.t,
      ...(at.wait != null ? { wait: at.wait } : {}),
    });
    next[i] = body(steps[j], steps[i]);
    next[j] = body(steps[i], steps[j]);
    onChange(next);
  };
  // Selection: click a step's number to select it, Shift+click another to
  // select everything in between. A selected block can be duplicated in one
  // go (pulses, multi-burn).
  const [picked, setPicked] = useState<[number, number] | null>(null);
  const anchor = useRef<number | null>(null);
  const range = picked && picked[1] < steps.length ? picked : null;
  const pick = (i: number, ev: MouseEvent) => {
    if (ev.shiftKey && anchor.current != null && anchor.current < steps.length) {
      setPicked([Math.min(anchor.current, i), Math.max(anchor.current, i)]);
    } else if (range && range[0] === i && range[1] === i) {
      anchor.current = null;
      setPicked(null);
    } else {
      anchor.current = i;
      setPicked([i, i]);
    }
  };
  // The copy goes right after the block with the same waits inside it; the
  // wait before the copy equals the wait before the block. Later steps move
  // back by the length of the copy. The copy becomes the selection, so
  // pressing Duplicate again adds one more repeat.
  const duplicateRange = () => {
    if (!range) return;
    const [a, b] = range;
    const offset = r3(steps[b].t - steps[a].t + gap(a));
    const copies = steps.slice(a, b + 1).map((s) => ({
      ...s,
      set: { ...s.set },
      ...(s.abort_sets ? { abort_sets: { ...s.abort_sets } } : {}),
      t: r3(s.t + offset),
    }));
    const moved = shiftFrom(steps, b + 1, offset);
    onChange([...moved.slice(0, b + 1), ...copies, ...moved.slice(b + 1)]);
    anchor.current = b + 1;
    setPicked([b + 1, b + 1 + (b - a)]);
  };
  // Confirmation: the sequence waits before the step until the operator
  // confirms on the dashboard. Without one in time the node aborts.
  const setConfirm = (i: number, c: Step["confirm"] | null) =>
    onChange(
      steps.map((s, j) => {
        if (j !== i) return s;
        const { confirm: _c, ...rest } = s;
        return c ? { ...rest, confirm: c } : rest;
      }),
    );
  const firstConfirm = steps.findIndex((s) => s.confirm);
  const setSet = (i: number, set: Step["set"]) =>
    onChange(steps.map((s, j) => (j === i ? { ...s, set } : s)));
  const setValue = (i: number, tag: string, v: string) => setSet(i, { ...steps[i].set, [tag]: v });
  const removeAction = (i: number, tag: string) => {
    const set = { ...steps[i].set };
    delete set[tag];
    setSet(i, set);
  };
  // is a named abort set active when step i starts
  const setActiveBefore = (i: number, name: string) => {
    let on = false;
    for (let j = 0; j < i; j++) {
      const a = steps[j].abort_sets?.[name];
      if (a) on = a === "activate";
    }
    return on;
  };
  const putSets = (i: number, sets: NonNullable<Step["abort_sets"]>, set = steps[i].set) =>
    onChange(
      steps.map((s, j) => {
        if (j !== i) return s;
        const { abort_sets: _old, ...rest } = s;
        return Object.keys(sets).length ? { ...rest, set, abort_sets: sets } : { ...rest, set };
      }),
    );
  // like a valve: a new row defaults to the opposite of the current state
  const defaultAction = (i: number, name: string) =>
    setActiveBefore(i, name) ? ("deactivate" as const) : ("activate" as const);
  const addSetRow = (i: number, name: string) =>
    putSets(i, { ...steps[i].abort_sets, [name]: defaultAction(i, name) });
  const setSetAction = (i: number, name: string, a: "activate" | "deactivate") =>
    putSets(i, { ...steps[i].abort_sets, [name]: a });
  const removeSetRow = (i: number, name: string) => {
    const next = { ...steps[i].abort_sets };
    delete next[name];
    putSets(i, next);
  };
  // pick another set for a row, keeping its place; the action follows the new set's state
  const changeSetRow = (i: number, from: string, to: string) =>
    putSets(
      i,
      Object.fromEntries(
        Object.entries(steps[i].abort_sets ?? {}).map(([k, a]) =>
          k === from ? [to, a === "deactivate" && !setActiveBefore(i, to) ? "activate" : a] : [k, a],
        ),
      ),
    );
  // a new, still empty action row turns into an abort-set row
  const unsetToAbortSet = (i: number, name: string) => {
    const set = { ...steps[i].set };
    delete set[UNSET];
    putSets(i, { ...steps[i].abort_sets, [name]: defaultAction(i, name) }, set);
  };
  // what earlier steps left an output at (idle if none touched it)
  const stateBefore = (i: number, tag: string) => {
    let v: string = idleWord(byTag.get(tag));
    for (let j = 0; j < i; j++) if (tag in steps[j].set) v = steps[j].set[tag];
    return v;
  };
  // switch the component of an action, keeping its place in the step
  const setComponent = (i: number, from: string, to: string) => {
    const o = byTag.get(to);
    const old = byTag.get(from);
    const cur = steps[i].set[from];
    let v: string;
    if (from === UNSET) v = stateBefore(i, to) === activeWord(o) ? idleWord(o) : activeWord(o);
    else v = cur === activeWord(old) ? activeWord(o) : idleWord(o);
    setSet(
      i,
      Object.fromEntries(Object.entries(steps[i].set).map(([k, x]) => (k === from ? [to, v] : [k, x]))),
    );
  };

  return (
    <div className="step-list">
      {range && (
        <div className="step-selbar">
          <span>
            {range[0] === range[1]
              ? `Step ${range[0] + 1} selected`
              : `Steps ${range[0] + 1}–${range[1] + 1} selected`}
          </span>
          <span className="sq-hint">Shift+click another step number to select a range</span>
          <button
            className="btn"
            disabled={steps.length + (range[1] - range[0] + 1) > MAX_STEPS}
            title="Repeat the selected steps right after them, with the same waits"
            onClick={duplicateRange}
          >
            <IcoCopy /> Duplicate
          </button>
          <button className="btn" onClick={() => setPicked(null)}>
            Clear
          </button>
        </div>
      )}
      {steps.map((s, i) => {
        const g = gap(i);
        const entries = Object.entries(s.set);
        const freeCount = outputs.filter((o) => !(o.tag in s.set)).length;
        const setRows = Object.entries(s.abort_sets ?? {});
        const freeSets = (sets ?? []).filter((n) => !(n in (s.abort_sets ?? {})));
        const rows = entries.length + setRows.length;
        const tight = i > 0 && g < MIN_GAP_S;
        return (
          <Fragment key={i}>
            {(i > 0 || g > 0) && (
              <div className={`step-wait${tight ? " bad" : ""}${i > 0 && g === 0 ? " empty" : ""}`}>
                <span className="step-wait-pill">
                  <IcoClock />
                  <span>Wait</span>
                  {s.wait != null ? (
                    <b className="step-wait-fixed" title="Set by the variable. Change it under Variables">
                      {Math.round(g * 1000)}
                    </b>
                  ) : (
                    <WaitInput ms={Math.round(g * 1000)} required={i > 0} onCommit={(ms) => setGap(i, ms / 1000)} />
                  )}
                  <span>ms</span>
                  {(varNames.length > 0 || s.wait != null) && (
                    <select
                      className={`step-wait-var${s.wait != null ? " on" : ""}`}
                      value={s.wait ?? ""}
                      title="Take this wait from a variable"
                      aria-label="Variable for this wait"
                      onChange={(e) => bindWait(i, e.target.value)}
                    >
                      <option value="">{s.wait != null ? "Fixed time" : "Variable…"}</option>
                      {s.wait != null && !(s.wait in vars) && <option value={s.wait}>{s.wait} (missing)</option>}
                      {varNames.map((n) => (
                        <option key={n} value={n}>
                          {n}
                        </option>
                      ))}
                    </select>
                  )}
                </span>
                {tight && (
                  <span className="step-warn">{g === 0 ? "Enter a wait time" : "At least 2 ms between steps"}</span>
                )}
                <button
                  className="step-wait-x"
                  title={i > 0 ? "Remove wait (merges the two steps)" : "Remove wait"}
                  onClick={() => dropWait(i)}
                >
                  <IcoX />
                </button>
              </div>
            )}
            {s.confirm && (
              <div className={`step-wait step-confirm${s.confirm.text.trim() ? "" : " bad"}`}>
                <span className="step-wait-pill">
                  <IcoCheck />
                  <span>Wait for confirmation</span>
                  <input
                    type="text"
                    className="step-confirm-text"
                    placeholder="What the operator confirms"
                    aria-label="What the operator confirms"
                    maxLength={80}
                    value={s.confirm.text}
                    onChange={(e) => setConfirm(i, { ...s.confirm!, text: e.target.value })}
                  />
                  <span>abort after</span>
                  <WaitInput
                    ms={s.confirm.timeout_s}
                    label="Abort after seconds without confirmation"
                    onCommit={(v) => setConfirm(i, { ...s.confirm!, timeout_s: Math.min(3600, Math.max(1, v)) })}
                  />
                  <span>s</span>
                </span>
                {!s.confirm.text.trim() && <span className="step-warn">Enter what to confirm</span>}
                <button className="step-wait-x" title="Remove the confirmation" onClick={() => setConfirm(i, null)}>
                  <IcoX />
                </button>
              </div>
            )}
            <div className={`step-card${range && i >= range[0] && i <= range[1] ? " selected" : ""}`}>
              <div
                className="step-head"
                title="Click to select, Shift+click to select a range"
                onClick={(ev) => pick(i, ev)}
              >
                <span className="step-num">{i + 1}</span>
                <span className="step-time" title="Time from start, follows from the waits above">
                  T+{s.t.toFixed(3)} s
                </span>
                {firstConfirm >= 0 && i >= firstConfirm && (
                  <span className="step-time-note" title="The time a confirmation takes is added">
                    + confirmation
                  </span>
                )}
              </div>
              <div className="step-actions">
                {entries.map(([tag, v]) => {
                  const o = byTag.get(tag);
                  const words = [activeWord(o), idleWord(o)];
                  return (
                    <div className="step-action" key={tag}>
                      <select
                        className={`seq-select step-comp${tag === UNSET ? " unset" : ""}`}
                        value={tag}
                        title={tag}
                        onChange={(e) =>
                          e.target.value.startsWith("@")
                            ? unsetToAbortSet(i, e.target.value.slice(1))
                            : setComponent(i, tag, e.target.value)
                        }
                      >
                        {tag === UNSET && <option value={UNSET}>Select component…</option>}
                        {tag === UNSET && freeSets.length > 0 && (
                          <optgroup label="Abort conditions">
                            {freeSets.map((n) => (
                              <option key={n} value={`@${n}`}>
                                {n}
                              </option>
                            ))}
                          </optgroup>
                        )}
                        {tag !== UNSET && !o && <option value={tag}>{tag} (unknown)</option>}
                        {outputs
                          .filter((x) => x.tag === tag || !(x.tag in s.set))
                          .map((x) => (
                            <option key={x.tag} value={x.tag}>
                              {optLabel(x)}
                            </option>
                          ))}
                      </select>
                      <div className="seg">
                        {words.map((w, k) => (
                          <button
                            key={w}
                            className={`${v === w ? "sel" : ""}${k === 0 ? " active-word" : ""}`}
                            onClick={() => setValue(i, tag, w)}
                          >
                            {cap(w)}
                          </button>
                        ))}
                      </div>
                      <button
                        className="step-action-x"
                        title="Remove this action"
                        disabled={rows === 1}
                        onClick={() => removeAction(i, tag)}
                      >
                        <IcoX />
                      </button>
                    </div>
                  );
                })}
                {setRows.map(([name, a]) => {
                  const known = sets?.includes(name) ?? false;
                  const wasOn = setActiveBefore(i, name);
                  return (
                    <div className="step-action step-abortset" key={`set-${name}`}>
                      <select
                        className={`seq-select step-comp${known ? "" : " unset"}`}
                        value={name}
                        title="Abort condition set"
                        onChange={(e) => changeSetRow(i, name, e.target.value)}
                      >
                        {!known && <option value={name}>{name} (missing)</option>}
                        {(sets ?? [])
                          .filter((n) => n === name || !(n in (s.abort_sets ?? {})))
                          .map((n) => (
                            <option key={n} value={n}>
                              Abort conditions: {n}
                            </option>
                          ))}
                      </select>
                      <div className="seg wide">
                        <button
                          className={`${a === "activate" ? "sel" : ""} active-word`}
                          onClick={() => setSetAction(i, name, "activate")}
                        >
                          Activate
                        </button>
                        <button
                          className={a === "deactivate" ? "sel" : ""}
                          disabled={!wasOn && a !== "deactivate"}
                          title={wasOn ? "" : "Not active at this point: no earlier step activated it"}
                          onClick={() => setSetAction(i, name, "deactivate")}
                        >
                          Deactivate
                        </button>
                      </div>
                      <button
                        className="step-action-x"
                        title="Remove from this step"
                        disabled={rows === 1}
                        onClick={() => removeSetRow(i, name)}
                      >
                        <IcoX />
                      </button>
                      {a === "deactivate" && !wasOn && (
                        <span className="step-warn">Not active at this point</span>
                      )}
                    </div>
                  );
                })}
                <div className="step-actions-foot">
                  <button
                    className="step-link"
                    title="Switch another component in the same step"
                    disabled={UNSET in s.set || freeCount === 0}
                    onClick={() => setValue(i, UNSET, "open")}
                  >
                    + Action
                  </button>
                  {sets && (
                    <button
                      className="step-link"
                      title={
                        sets.length
                          ? "Activate or deactivate a set of abort conditions in this step"
                          : "Define a set in the Abort conditions tab first"
                      }
                      disabled={freeSets.length === 0}
                      onClick={() => addSetRow(i, freeSets[0])}
                    >
                      + Abort conditions
                    </button>
                  )}
                  {sets && !s.confirm && (
                    <button
                      className="step-link"
                      title="Wait before this step until the operator confirms on the dashboard"
                      onClick={() => setConfirm(i, { text: "", timeout_s: 60 })}
                    >
                      + Confirmation
                    </button>
                  )}
                  {UNSET in s.set && <span className="step-warn">Select a component</span>}
                </div>
              </div>
              <div className="step-tools">
                <button className="panel-btn" title="Insert step below" onClick={() => addAfter(i)}>
                  <IcoPlus />
                </button>
                <button className="panel-btn" title="Move up" disabled={i === 0} onClick={() => move(i, -1)}>
                  <IcoUp />
                </button>
                <button
                  className="panel-btn"
                  title="Move down"
                  disabled={i === steps.length - 1}
                  onClick={() => move(i, 1)}
                >
                  <IcoDown />
                </button>
                <button className="panel-btn" title="Duplicate step" onClick={() =>
                    addAfter(i, {
                      set: { ...s.set },
                      ...(setRows.length ? { abort_sets: { ...s.abort_sets } } : {}),
                    })
                  }
                >
                  <IcoCopy />
                </button>
                <button className="panel-btn danger" title="Delete step" onClick={() => removeStep(i)}>
                  <IcoX />
                </button>
              </div>
            </div>
          </Fragment>
        );
      })}
      <div className="step-foot">
        <button className="btn" onClick={() => addAfter(steps.length - 1)}>
          + Step
        </button>
        <span className={`step-count${steps.length > MAX_STEPS ? " bad" : ""}`}>
          {steps.length} / {MAX_STEPS} steps
        </span>
      </div>
    </div>
  );
}

function Section({
  title,
  hint,
  action,
  children,
}: {
  title: string;
  hint?: string;
  action?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <section className="sq-section">
      <div className="sq-section-head">
        <h3>{title}</h3>
        {hint && <span className="sq-hint">{hint}</span>}
        {action}
      </div>
      {children}
    </section>
  );
}

// -------------------------------------------- preconditions / redlines table

function BoundsTable({
  rows,
  inputs,
  persist,
  onChange,
}: {
  rows: BoundCfg[];
  inputs: ChannelInfo[];
  persist: boolean; // redlines have persist_ms, preconditions don't
  onChange: (rows: BoundCfg[]) => void;
}) {
  const upd = (i: number, patch: Partial<BoundCfg>) =>
    onChange(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  return (
    <table className="value-table">
      <thead>
        <tr style={{ color: "var(--text-faint)", fontSize: 11.5, textTransform: "uppercase" }}>
          <td>channel</td>
          <td>min</td>
          <td>max</td>
          {persist && <td>persist ms</td>}
          <td />
        </tr>
      </thead>
      <tbody>
        {rows.map((r, i) => (
          <tr key={i}>
            <td>
              <select
                className="seq-select"
                value={r.tag}
                onChange={(e) => upd(i, { tag: e.target.value })}
              >
                {!inputs.some((c) => c.tag === r.tag) && <option value={r.tag}>{r.tag}</option>}
                {inputs.map((c) => (
                  <option key={c.tag} value={c.tag}>
                    {c.tag}
                  </option>
                ))}
              </select>
            </td>
            <td>
              <input
                className="modal-input seq-t"
                type="number"
                value={r.min ?? ""}
                onChange={(e) => upd(i, { min: num(e.target.value) })}
              />
            </td>
            <td>
              <input
                className="modal-input seq-t"
                type="number"
                value={r.max ?? ""}
                onChange={(e) => upd(i, { max: num(e.target.value) })}
              />
            </td>
            {persist && (
              <td>
                <input
                  className="modal-input seq-t"
                  type="number"
                  min="0"
                  value={r.persist_ms ?? 50}
                  onChange={(e) => upd(i, { persist_ms: parseInt(e.target.value) || 0 })}
                />
              </td>
            )}
            <td>
              <button className="panel-btn" onClick={() => onChange(rows.filter((_, j) => j !== i))}>
                ✕
              </button>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

// ---------------------------------------------------------------- timeline

function niceTick(endMs: number): number {
  for (const t of [10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 30000, 60000])
    if (endMs / t <= 10) return t;
  return 120000;
}

type TlOutput = TimelineData["outputs"][number];
const bitOn = (word: number, o: TlOutput) => ((word >> o.bit) & 1) === o.active_level;

// One chart of the compiled table: a lane per output, numbered step markers,
// and a cursor that reads the state at the hovered time.
function TimelineChart({
  title,
  tl,
  steps,
  endMs,
  lanes,
  label,
  bands,
}: {
  title: string;
  tl: TimelineData;
  steps: { t_ms: number; word: number }[];
  endMs: number;
  lanes: TlOutput[];
  label: (tag: string) => string;
  /** abort-set switches (sorted by time); undefined = no band */
  bands?: { t_ms: number; name: string }[];
}) {
  const [hover, setHover] = useState<number | null>(null);
  const labelW = 128;
  const plotW = 660;
  const W = labelW + plotW + 16;
  const laneH = 16;
  const gap = 6;
  const bandH = bands ? 22 : 0;
  const topH = 20 + bandH;
  const axisH = 20;
  const H = topH + lanes.length * (laneH + gap) + axisH;
  const end = Math.max(endMs, 1);
  const span = end * 1.08; // tail, so the state after the last step is visible
  const sx = (t: number) => labelW + (t / span) * plotW;
  const tick = niceTick(span);
  const ticks: number[] = [];
  for (let t = 0; t <= span; t += tick) ticks.push(t);
  const wordAt = (t: number) => {
    let w = tl.safe_word;
    for (const s of steps) if (s.t_ms <= t) w = s.word;
    return w;
  };
  const onNow = hover === null ? [] : lanes.filter((o) => bitOn(wordAt(hover), o));
  const setAt = (t: number) => (bands ?? []).filter((b) => b.t_ms <= t).pop()?.name || null;
  // step numbers, skipped where they would overlap
  let lastX = -99;
  const marks = steps.map((s, i) => {
    const x = sx(s.t_ms);
    const show = x - lastX >= 13;
    if (show) lastX = x;
    return { x, n: i + 1, show };
  });

  return (
    <div className="tl">
      <div className="tl-head">
        <span className="tl-title">{title}</span>
        <span className="tl-read">
          {hover === null ? (
            <span className="tl-read-idle">Move over the chart to read the state at a time</span>
          ) : (
            <>
              <b>T+{(hover / 1000).toFixed(3)} s</b>
              {onNow.length > 0 ? ` · active: ${onNow.map((o) => label(o.tag)).join(", ")}` : " · nothing active"}
              {bands && ` · abort sets: ${setAt(hover) ?? "none"}`}
            </>
          )}
        </span>
      </div>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="tl-svg"
        onMouseMove={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          const t = (((e.clientX - r.left) * (W / r.width) - labelW) / plotW) * span;
          setHover(t < 0 || t > span ? null : t);
        }}
        onMouseLeave={() => setHover(null)}
      >
        {ticks.map((t) => (
          <g key={t}>
            <line x1={sx(t)} y1={topH} x2={sx(t)} y2={H - axisH + 4} stroke="var(--border)" />
            <text x={sx(t)} y={H - 5} fill="var(--text-faint)" fontSize="10" textAnchor="middle">
              {t >= 1000 ? `${t / 1000} s` : `${t} ms`}
            </text>
          </g>
        ))}
        {bands && (
          <g>
            <text x={labelW - 10} y={20 + 12} fill="var(--text-dim)" fontSize="11" textAnchor="end">
              Abort sets
            </text>
            <rect x={labelW} y={20} width={plotW} height={16} fill="var(--bg-panel)" rx="2" />
            {bands.map((b, k) => {
              const x0 = sx(b.t_ms);
              const x1 = k + 1 < bands.length ? sx(bands[k + 1].t_ms) : labelW + plotW;
              if (!b.name) return null;
              return (
                <g key={k}>
                  <rect
                    x={x0}
                    y={20}
                    width={Math.max(x1 - x0 - 1, 2)}
                    height={16}
                    rx="2"
                    fill="var(--text)"
                    opacity={k % 2 ? 0.22 : 0.12}
                  />
                  {x1 - x0 > b.name.length * 6 + 10 && (
                    <text x={x0 + 6} y={20 + 12} fill="var(--text)" fontSize="10.5" fontWeight="600">
                      {b.name}
                    </text>
                  )}
                </g>
              );
            })}
          </g>
        )}
        {marks.map((m) => (
          <g key={m.n}>
            <line
              x1={m.x}
              y1={topH - 4}
              x2={m.x}
              y2={H - axisH}
              stroke="var(--border-strong)"
              strokeDasharray="2 3"
            />
            {m.show && (
              <text x={m.x} y={11} fill="var(--text-dim)" fontSize="10" fontWeight="600" textAnchor="middle">
                {m.n}
              </text>
            )}
          </g>
        ))}
        {lanes.map((o, row) => {
          const y = topH + row * (laneH + gap);
          const segs: [number, number][] = [];
          let active = bitOn(tl.safe_word, o);
          let start = 0;
          for (const s of steps) {
            const act = bitOn(s.word, o);
            if (act !== active) {
              if (active) segs.push([start, s.t_ms]);
              else start = s.t_ms;
              active = act;
            }
          }
          if (active) segs.push([start, span]);
          const color = o.kind === "igniter" ? "var(--amber)" : "var(--green)";
          return (
            <g key={o.tag}>
              <text x={labelW - 10} y={y + laneH - 4} fill="var(--text)" fontSize="11" textAnchor="end">
                {label(o.tag)}
              </text>
              <rect x={labelW} y={y} width={plotW} height={laneH} fill="var(--bg-panel)" rx="2" />
              {segs.map(([t0, t1], k) => (
                <rect
                  key={k}
                  x={sx(t0)}
                  y={y}
                  width={Math.max(sx(t1) - sx(t0), 2)}
                  height={laneH}
                  fill={color}
                  opacity="0.8"
                  rx="2"
                />
              ))}
            </g>
          );
        })}
        {hover !== null && (
          <line x1={sx(hover)} y1={topH - 4} x2={sx(hover)} y2={H - axisH} stroke="var(--text)" />
        )}
      </svg>
    </div>
  );
}

// ------------------------------------------------------------------ the page

const freshSequence = (outputs: ChannelInfo[]): SequenceConfig => {
  const safeSet: Record<string, string> = {};
  for (const o of outputs)
    safeSet[o.tag] = o.kind === "igniter" ? "off" : o.fail_safe === "open" ? "open" : "close";
  return {
    name: "new_sequence",
    description: "",
    test_type: null,
    preconditions: [],
    steps: [{ t: 0, set: { ...safeSet } }],
    abort: [{ t: 0, set: { ...safeSet } }],
    allow_unsafe_end: false,
    redlines: [],
  };
};

// the per-sequence max duration is no longer edited: drop it from the document
const noCap = (c: SequenceConfig): SequenceConfig => {
  const { max_duration_s: _drop, ...rest } = c;
  return rest;
};

export function SequencesEditor() {
  const channels = useStore((s) => s.channels);
  const outputs = useMemo(
    () =>
      channels
        .filter((c) => c.kind === "valve" || c.kind === "igniter")
        .sort((a, b) => (a.bit ?? 0) - (b.bit ?? 0)),
    [channels],
  );
  const inputs = useMemo(
    () => channels.filter(isReadable),
    [channels],
  );

  const [list, setList] = useState<SequenceInfo[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [cfg, setCfg] = useState<SequenceConfig | null>(null);
  const [editable, setEditable] = useState(true);
  const [dirty, setDirty] = useState(false);
  const [result, setResult] = useState<ValidateOk | null>(null);
  const [errors, setErrors] = useState<{ loc: string; msg: string }[]>([]);
  const [msg, setMsg] = useState("");
  const [saveAs, setSaveAs] = useState("");

  const refreshList = () =>
    fetchSequences()
      .then((r) => setList(r.sequences))
      .catch(() => {});
  useEffect(() => {
    refreshList();
  }, []);

  const select = async (name: string) => {
    try {
      const r = await fetchSequenceConfig(name);
      setSelected(name);
      setCfg(r.config);
      setEditable(r.editable);
      setDirty(false);
      setMsg(r.editable ? "" : "read-only: this sequence is loaded on the device (reset to edit)");
    } catch (e) {
      setMsg(String(e));
    }
  };

  // debounced dry-run compile -> report + timeline, or per-field errors
  useEffect(() => {
    if (!cfg) return;
    const h = setTimeout(() => {
      validateSequence(cfg).then((r) => {
        if (r.ok) {
          setResult(r);
          setErrors([]);
        } else {
          setResult(null);
          setErrors(r.errors);
        }
      });
    }, 400);
    return () => clearTimeout(h);
  }, [cfg]);

  const upd = (patch: Partial<SequenceConfig>) => {
    if (!cfg) return;
    setCfg(noCap({ ...cfg, ...patch }));
    setDirty(true);
  };

  const vars: Vars = cfg?.variables ?? {};
  // new variable values re-time every step that waits on one
  const setVars = (next: Vars, fix: (l: Step[]) => Step[] = (l) => l) => {
    if (!cfg) return;
    upd({
      variables: next,
      steps: applyVars(fix(cfg.steps), next),
      abort: applyVars(fix(cfg.abort), next),
    });
  };

  const doSave = async (name: string) => {
    if (!cfg || !name) return;
    setMsg("saving…");
    try {
      const r = await saveSequence(name, noCap(cfg));
      setMsg(`saved ${name}.yaml (backup: ${r.backup ? "yes" : "none"})`);
      setDirty(false);
      setSelected(name);
      setCfg({ ...cfg, name });
      setSaveAs("");
      refreshList();
    } catch (e) {
      setMsg(String(e).replace(/^Error: /, ""));
    }
  };

  const isNew = cfg !== null && selected === null;
  const [saveAsOpen, setSaveAsOpen] = useState(false);
  const [confirmSave, setConfirmSave] = useState<string | null>(null); // name about to be saved
  const [docKey, setDocKey] = useState(0); // remounts the document -> short fade-in
  const startNew = () => {
    setSelected(null);
    setCfg(freshSequence(outputs));
    setEditable(true);
    setDirty(true);
    setMsg("");
    setSaveAsOpen(false);
    setDocKey((k) => k + 1);
  };
  const open = (name: string) => {
    setSaveAsOpen(false);
    select(name).then(() => setDocKey((k) => k + 1));
  };
  const discard = () => {
    if (selected) return open(selected);
    setCfg(null);
    setDirty(false);
    setResult(null);
    setErrors([]);
    setMsg("");
  };
  const [tab, setTab] = useState<"steps" | "abort" | "conditions" | "pre">("steps");
  const abortSets = cfg?.abort_sets ?? {};
  const setNames = Object.keys(abortSets);
  const setLimitCount = Object.values(abortSets).reduce((n, l) => n + l.length, 0);
  const [newSet, setNewSet] = useState("");
  const newSetOk = /^[a-zA-Z0-9_-]+$/.test(newSet) && !(newSet in abortSets);
  const addSet = () => {
    if (!newSetOk) return;
    upd({ abort_sets: { ...abortSets, [newSet]: [] } });
    setNewSet("");
  };
  // renaming keeps the order of the sets and follows through to the steps
  const renameSet = (from: string, to: string) => {
    if (!cfg || from === to || !/^[a-zA-Z0-9_-]+$/.test(to) || to in abortSets) return;
    upd({
      abort_sets: Object.fromEntries(Object.entries(abortSets).map(([k, v]) => [k === from ? to : k, v])),
      steps: cfg.steps.map((s) =>
        s.abort_sets && from in s.abort_sets
          ? {
              ...s,
              abort_sets: Object.fromEntries(
                Object.entries(s.abort_sets).map(([k, a]) => [k === from ? to : k, a]),
              ),
            }
          : s,
      ),
    });
  };
  // deleting a set also removes its activation from the steps (and steps left empty)
  const deleteSet = (name: string) => {
    if (!cfg) return;
    const { [name]: _gone, ...rest } = abortSets;
    upd({
      abort_sets: rest,
      steps: cfg.steps
        .map((s): SequenceConfig["steps"][number] => {
          if (!s.abort_sets || !(name in s.abort_sets)) return s;
          const { abort_sets: all, ...step } = s;
          const { [name]: _a, ...others } = all;
          return Object.keys(others).length ? { ...step, abort_sets: others } : step;
        })
        .filter((s) => Object.keys(s.set).length > 0 || Object.keys(s.abort_sets ?? {}).length > 0),
    });
  };
  const usedIn = (name: string) =>
    cfg?.steps.filter((s) => s.abort_sets?.[name] === "activate").length ?? 0;
  const outLabel = (tag: string) => channels.find((c) => c.tag === tag)?.name || shortTag(tag);
  const TABS = cfg
    ? ([
        { id: "steps", label: "Sequence", count: cfg.steps.length },
        { id: "abort", label: "Abort sequence", count: cfg.abort.length },
        { id: "conditions", label: "Abort conditions", count: cfg.redlines.length + setLimitCount },
        { id: "pre", label: "Preconditions", count: cfg.preconditions.length },
      ] as const)
    : [];
  // which tab an error belongs to, from the field it names
  const errTabs = new Set(
    errors.map((e) => {
      const txt = `${e.loc} ${e.msg}`;
      if (/\bredlines?\b/.test(txt)) return "conditions";
      if (/\bpreconditions?\b/.test(txt)) return "pre";
      if (/\babort\b/.test(txt) && !/\bsteps\b/.test(txt)) return "abort";
      return "steps";
    }),
  );
  const TEST_TYPES: Record<string, string> = {
    engine: "Hot fire",
    igniter: "Igniter",
    cold_flow: "Cold flow",
  };

  // everything the sequence does, as text: for the check before saving
  const fmtBound = (r: BoundCfg) =>
    `${outLabel(r.tag)} ${[r.min != null ? `min ${r.min}` : "", r.max != null ? `max ${r.max}` : ""]
      .filter(Boolean)
      .join(", ")}${r.persist_ms != null ? ` for ${r.persist_ms} ms` : ""}`;
  const stepRows = (steps: SequenceConfig["steps"]) =>
    steps.map((st, i) => (
      <tr key={i}>
        <td className="n">{i + 1}</td>
        <td className="t">T+{st.t.toFixed(3)} s</td>
        <td>
          {[
            ...Object.entries(st.set).map(([tag, v]) => `${outLabel(tag)} ${v}`),
            ...Object.entries(st.abort_sets ?? {}).map(([n, a2]) => `${a2} abort conditions "${n}"`),
          ].join(" · ")}
        </td>
      </tr>
    ));
  const fullListing = () =>
    cfg && (
      <div className="sq-listing">
        <div className="sq-listing-title">Sequence</div>
        <table>
          <tbody>{stepRows(cfg.steps)}</tbody>
        </table>
        <div className="sq-listing-title">Abort sequence</div>
        <table>
          <tbody>{stepRows(cfg.abort)}</tbody>
        </table>
        <div className="sq-listing-title">Abort conditions</div>
        <ul>
          {cfg.redlines.map((r, i) => (
            <li key={`a${i}`}>Always: {fmtBound(r)}</li>
          ))}
          {Object.entries(abortSets).flatMap(([n, l]) =>
            l.map((r, i) => (
              <li key={`${n}${i}`}>
                {n}: {fmtBound(r)}
              </li>
            )),
          )}
          {cfg.redlines.length + setLimitCount === 0 && <li>None</li>}
        </ul>
        <div className="sq-listing-title">Preconditions</div>
        <ul>
          {cfg.preconditions.map((r, i) => (
            <li key={i}>{fmtBound(r)}</li>
          ))}
          {cfg.preconditions.length === 0 && <li>None</li>}
        </ul>
      </div>
    );
  const previewBody = () => {
    if (!result || !cfg) return null;
                const tl = result.timeline;
                const words = [tl.safe_word, ...tl.steps.map((s) => s.word), ...tl.abort.map((s) => s.word)];
                const lanes = tl.outputs.filter((o) => words.some((w) => bitOn(w, o)));
                const hidden = tl.outputs.length - lanes.length;
                const endWord = tl.steps.length ? tl.steps[tl.steps.length - 1].word : tl.safe_word;
                const endOn = tl.outputs.filter((o) => bitOn(endWord, o) !== bitOn(tl.safe_word, o));
                return (
                  <>
                    <div
                      className="sq-summary"
                      title={`CRC 0x${result.report.crc16.toString(16).toUpperCase().padStart(4, "0")} · ${result.report.size_bytes} B`}
                    >
                      <span>
                        <b>{(tl.duration_ms / 1000).toFixed(2)} s</b> duration
                      </span>
                      <span>
                        <b>{result.report.n_steps}</b> step{result.report.n_steps === 1 ? "" : "s"}
                      </span>
                      <span>
                        <b>{result.report.n_abort_steps}</b> abort step{result.report.n_abort_steps === 1 ? "" : "s"} over{" "}
                        {(tl.abort_duration_ms / 1000).toFixed(2)} s
                      </span>
                      <span>
                        <b>{cfg.redlines.length + setLimitCount}</b> abort condition
                        {cfg.redlines.length + setLimitCount === 1 ? "" : "s"}
                        {setNames.length > 0 && ` in ${setNames.length} set${setNames.length > 1 ? "s" : ""}`}
                      </span>
                      <span>
                        <b>{cfg.preconditions.length}</b> precondition{cfg.preconditions.length === 1 ? "" : "s"}
                      </span>
                      {endOn.length === 0 ? (
                        <span className="good">Ends in the safe state</span>
                      ) : (
                        <span className="warn">
                          Ends away from the safe state: {endOn.map((o) => outLabel(o.tag)).join(", ")}
                        </span>
                      )}
                    </div>
                    {result.report.warnings.map((w, i) => (
                      <div key={i} className="sq-warning">
                        ⚠ {w}
                      </div>
                    ))}
                    <TimelineChart
                      title="Sequence"
                      tl={tl}
                      steps={tl.steps}
                      endMs={tl.duration_ms}
                      lanes={lanes}
                      label={outLabel}
                      bands={
                        setNames.length > 0
                          ? (() => {
                              // active sets after every step that changes them
                              let on: string[] = [];
                              const out: { t_ms: number; name: string }[] = [];
                              for (const s of cfg.steps) {
                                const ch = Object.entries(s.abort_sets ?? {});
                                if (!ch.length) continue;
                                for (const [n, a] of ch)
                                  on = a === "activate" ? [...on.filter((x) => x !== n), n] : on.filter((x) => x !== n);
                                out.push({ t_ms: Math.round(s.t * 1000), name: on.join(" + ") });
                              }
                              return out;
                            })()
                          : undefined
                      }
                    />
                    <TimelineChart
                      title="On abort"
                      tl={tl}
                      steps={tl.abort}
                      endMs={tl.abort_duration_ms}
                      lanes={lanes}
                      label={outLabel}
                    />
                    {hidden > 0 && (
                      <div className="sq-none">
                        {hidden} output{hidden > 1 ? "s" : ""} never switched, not shown
                      </div>
                    )}
                  </>
                );
  };

  return (
    <div className="sq-page">
      <aside className="sq-rail">
        <div className="sq-rail-head">
          <span className="sq-rail-title">Sequences</span>
          <button className="btn" onClick={startNew}>
            + New
          </button>
        </div>
        <div className="sq-rail-list">
          {isNew && (
            <div className="sq-item active">
              <span className="sq-item-top">
                <span className="sq-item-name">{cfg.name || "New sequence"}</span>
                <span className="chip warn">New</span>
              </span>
              <span className="sq-item-meta">Not saved yet</span>
            </div>
          )}
          {list.map((s) => (
            <button
              key={s.name}
              className={`sq-item${selected === s.name ? " active" : ""}`}
              onClick={() => open(s.name)}
            >
              <span className="sq-item-top">
                <span className="sq-item-name">{s.name}</span>
                {s.loaded && (
                  <span className="chip state-LOADED" title="Currently loaded on the T7">
                    On T7
                  </span>
                )}
              </span>
              {s.description && <span className="sq-item-desc">{s.description}</span>}
              <span className="sq-item-meta">
                {s.n_steps} steps
                {s.redlines.length > 0 &&
                  ` · ${s.redlines.length} abort condition${s.redlines.length > 1 ? "s" : ""}`}
              </span>
            </button>
          ))}
          {list.length === 0 && !isNew && <div className="sq-item-meta">No sequences yet</div>}
        </div>
      </aside>

      <div className="sq-main">
        {!cfg && <div className="placeholder">Select a sequence, or create a new one</div>}

        {cfg && (
          <div className="sq-doc" key={docKey}>
            <header className="sq-head">
              <div className="sq-head-title">
                <h2>{cfg.name || "New sequence"}</h2>
                {!editable && (
                  <span className="chip state-LOADED" title="Reset the sequencer to edit this sequence">
                    Read-only · loaded on T7
                  </span>
                )}
                {dirty && editable && (
                  <span className="chip warn">
                    <span className="dot" />
                    Unsaved
                  </span>
                )}
                {errors.length > 0 ? (
                  <span className="chip bad">
                    {errors.length} error{errors.length > 1 ? "s" : ""}
                  </span>
                ) : (
                  result && <span className="chip ok">Valid</span>
                )}
              </div>
              <div className="sq-head-actions">
                {msg && editable && <span className="sq-msg">{msg}</span>}
                {saveAsOpen ? (
                  <>
                    <input
                      className="modal-input"
                      style={{ width: 170, flex: "none" }}
                      placeholder="Name of the copy"
                      autoFocus
                      value={saveAs}
                      onChange={(e) => setSaveAs(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Escape") setSaveAsOpen(false);
                        if (e.key === "Enter" && saveAs && errors.length === 0)
                          setConfirmSave(saveAs);
                      }}
                    />
                    <button
                      className="btn active"
                      disabled={!saveAs || errors.length > 0}
                      onClick={() => setConfirmSave(saveAs)}
                    >
                      Save copy
                    </button>
                    <button className="btn" onClick={() => setSaveAsOpen(false)}>
                      Cancel
                    </button>
                  </>
                ) : (
                  <>
                    {dirty && editable && (
                      <button
                        className="btn"
                        title={isNew ? "Drop this new sequence" : "Undo all changes since the last save"}
                        onClick={discard}
                      >
                        Discard
                      </button>
                    )}
                    {!isNew && (
                      <button className="btn" onClick={() => setSaveAsOpen(true)}>
                        Save as…
                      </button>
                    )}
                    <button
                      className="btn active"
                      disabled={!editable || !dirty || errors.length > 0 || (isNew && !cfg.name)}
                      onClick={() => setConfirmSave(isNew ? cfg.name : (selected ?? cfg.name))}
                    >
                      Save
                    </button>
                  </>
                )}
              </div>
            </header>

            {errors.length > 0 && (
              <div className="seq-errors">
                {errors.map((e, i) => (
                  <div key={i}>
                    {e.loc !== "compile" && <span style={{ color: "var(--text-faint)" }}>{e.loc} </span>}
                    {e.msg}
                  </div>
                ))}
              </div>
            )}

            <fieldset disabled={!editable} className="seq-fields">
              <Section title="Details">
                <div className="sq-form">
                  <label className="sq-field">
                    <span>Name</span>
                    <input
                      className="modal-input"
                      value={cfg.name}
                      disabled={!isNew}
                      title={isNew ? "" : "Use Save as… to store it under another name"}
                      onChange={(e) => upd({ name: e.target.value })}
                    />
                  </label>
                  <label
                    className="sq-field"
                    title="Test type stamped on runs of this sequence (Hopper Test Lab)"
                  >
                    <span>Test type</span>
                    <select
                      className="seq-select"
                      value={cfg.test_type ?? ""}
                      onChange={(e) =>
                        upd({ test_type: (e.target.value || null) as SequenceConfig["test_type"] })
                      }
                    >
                      <option value="">None</option>
                      {Object.entries(TEST_TYPES).map(([k, v]) => (
                        <option key={k} value={k}>
                          {v}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="sq-field wide">
                    <span>Description</span>
                    <input
                      className="modal-input"
                      value={cfg.description}
                      onChange={(e) => upd({ description: e.target.value })}
                    />
                  </label>
                  <label className="sq-check">
                    <input
                      type="checkbox"
                      checked={cfg.allow_unsafe_end}
                      onChange={(e) => upd({ allow_unsafe_end: e.target.checked })}
                    />
                    Allow unsafe end
                  </label>
                </div>
              </Section>

              <Section
                title="Variables"
                hint="Times you change often, like an ox lead. Pick one as a wait in the steps, then change it here."
                action={
                  <button
                    className="btn sq-add"
                    onClick={() => {
                      let n = 1;
                      while (`var_${n}` in vars) n++;
                      setVars({ ...vars, [`var_${n}`]: 0.1 });
                    }}
                  >
                    + Variable
                  </button>
                }
              >
                <VariablesTable
                  vars={vars}
                  uses={(n) => [...cfg.steps, ...cfg.abort].filter((s) => s.wait === n).length}
                  onChange={setVars}
                  onRename={(from, to) =>
                    setVars(
                      Object.fromEntries(Object.entries(vars).map(([k, v]) => [k === from ? to : k, v])),
                      (l) => retarget(l, from, to),
                    )
                  }
                  onRemove={(name) => {
                    const { [name]: _gone, ...rest } = vars;
                    setVars(rest, (l) => retarget(l, name, null));
                  }}
                />
              </Section>

              <div className="sq-tabs" role="tablist">
                {TABS.map((t) => (
                  <button
                    key={t.id}
                    role="tab"
                    aria-selected={tab === t.id}
                    className={`sq-tab${tab === t.id ? " active" : ""}`}
                    onClick={() => setTab(t.id)}
                  >
                    {t.label}
                    <span className="sq-tab-count">{t.count}</span>
                    {errTabs.has(t.id) && <span className="sq-tab-err" title="Has errors" />}
                  </button>
                ))}
              </div>

              {tab === "steps" && (
                <div className="sq-panel">
                  <div className="sq-panel-head">
                    <span className="sq-hint">Runs from top to bottom after Run.</span>
                  </div>
                  <StepList
                    steps={cfg.steps}
                    outputs={outputs}
                    sets={setNames}
                    vars={vars}
                    onChange={(steps) => upd({ steps })}
                  />
                </div>
              )}

              {tab === "abort" && (
                <div className="sq-panel">
                  <div className="sq-panel-head">
                    <span className="sq-hint">Runs on abort, from any point of the sequence.</span>
                  </div>
                  <StepList steps={cfg.abort} outputs={outputs} vars={vars} onChange={(abort) => upd({ abort })} />
                </div>
              )}

              {tab === "conditions" && (
                <div className="sq-panel">
                  <div className="sq-panel-head">
                    <span className="sq-hint">
                      Limits that abort the sequence automatically when a value leaves them.
                    </span>
                  </div>

                  <div className="sq-set">
                    <div className="sq-set-head">
                      <span className="sq-set-name">Always active</span>
                      <span className="sq-hint">From arming until the sequence ends. Cannot be switched off.</span>
                      <button
                        className="btn sq-add"
                        onClick={() =>
                          upd({
                            redlines: [...cfg.redlines, { tag: inputs[0]?.tag ?? "", max: 0, persist_ms: 50 }],
                          })
                        }
                      >
                        + Limit
                      </button>
                    </div>
                    {cfg.redlines.length > 0 ? (
                      <BoundsTable
                        rows={cfg.redlines}
                        inputs={inputs}
                        persist={true}
                        onChange={(redlines) => upd({ redlines })}
                      />
                    ) : (
                      <div className="sq-none">None</div>
                    )}
                  </div>

                  {setNames.map((name) => (
                    <div className="sq-set" key={name}>
                      <div className="sq-set-head">
                        <input
                          className="modal-input sq-set-input"
                          defaultValue={name}
                          key={name}
                          title="Name of this set"
                          onBlur={(e) => {
                            renameSet(name, e.target.value.trim());
                            e.target.value = name;
                          }}
                          onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
                        />
                        <span className={`sq-hint${usedIn(name) ? "" : " warn"}`}>
                          {usedIn(name)
                            ? `Activated by ${usedIn(name)} step${usedIn(name) > 1 ? "s" : ""}`
                            : "Not activated by any step yet"}
                        </span>
                        <button
                          className="btn sq-add"
                          onClick={() =>
                            upd({
                              abort_sets: {
                                ...abortSets,
                                [name]: [
                                  ...abortSets[name],
                                  { tag: inputs[0]?.tag ?? "", max: 0, persist_ms: 50 },
                                ],
                              },
                            })
                          }
                        >
                          + Limit
                        </button>
                        <button className="panel-btn danger" title="Delete this set" onClick={() => deleteSet(name)}>
                          <IcoX />
                        </button>
                      </div>
                      {abortSets[name].length > 0 ? (
                        <BoundsTable
                          rows={abortSets[name]}
                          inputs={inputs}
                          persist={true}
                          onChange={(rows) => upd({ abort_sets: { ...abortSets, [name]: rows } })}
                        />
                      ) : (
                        <div className="sq-none">No limits: while this set is active, only "Always active" applies</div>
                      )}
                    </div>
                  ))}

                  <div className="sq-set-new">
                    <input
                      className="modal-input"
                      placeholder="Name of a new set, e.g. ignition"
                      value={newSet}
                      onChange={(e) => setNewSet(e.target.value)}
                      onKeyDown={(e) => e.key === "Enter" && addSet()}
                    />
                    <button className="btn" disabled={!newSetOk} onClick={addSet}>
                      + New set
                    </button>
                    <span className="sq-hint">
                      Steps in the Sequence tab activate and deactivate a set.
                    </span>
                  </div>
                </div>
              )}

              {tab === "pre" && (
                <div className="sq-panel">
                  <div className="sq-panel-head">
                    <span className="sq-hint">Must hold before the sequence can be armed.</span>
                    <button
                      className="btn sq-add"
                      onClick={() =>
                        upd({
                          preconditions: [...cfg.preconditions, { tag: inputs[0]?.tag ?? "", min: 0 }],
                        })
                      }
                    >
                      + Add
                    </button>
                  </div>
                  {cfg.preconditions.length > 0 ? (
                    <BoundsTable
                      rows={cfg.preconditions}
                      inputs={inputs}
                      persist={false}
                      onChange={(preconditions) => upd({ preconditions })}
                    />
                  ) : (
                    <div className="sq-none">None</div>
                  )}
                </div>
              )}
            </fieldset>

            {result && (
              <Section title="Preview" hint="The compiled table, as it runs on the T7">
                {previewBody()}
              </Section>
            )}
          </div>
        )}
      </div>

      {confirmSave && cfg && (
        <div className="modal-overlay" onClick={() => setConfirmSave(null)}>
          <div className="modal sq-confirm" onClick={(e) => e.stopPropagation()}>
            <div className="modal-title">
              {confirmSave === selected ? `Save changes to ${confirmSave}?` : `Save as ${confirmSave}?`}
            </div>
            <div className="sq-confirm-text">
              <b>Double-check before saving.</b> This sequence switches real valves and the igniter.
              Make sure the steps, the abort sequence and the abort conditions are what you intend.
              {confirmSave === selected && " The saved version is replaced; the node keeps a backup of it."}
            </div>
            <details className="sq-confirm-preview">
              <summary>Preview the full sequence</summary>
              {previewBody()}
              {fullListing()}
            </details>
            <div className="modal-actions">
              <button className="btn" onClick={() => setConfirmSave(null)}>
                Back to editing
              </button>
              <button
                className="btn active"
                disabled={errors.length > 0}
                onClick={() => {
                  const name = confirmSave;
                  setConfirmSave(null);
                  doSave(name).then(() => setSaveAsOpen(false));
                }}
              >
                Save
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
