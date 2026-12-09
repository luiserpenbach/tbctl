import { useEffect, useRef, useState } from "react";
import { abortSequence, fetchDashboard, fetchStatus, saveDashboard, setControlMode } from "../api";
import { useStore, type View } from "../store";
import { getThemePref, setThemePref, type ThemePref } from "../theme-pref";
import { ConnectionModal } from "./ConnectionModal";
import { RecorderModal } from "./panels/RecorderPanel";

const NAV: [View, string][] = [
  ["dashboard", "Dashboard"],
  ["runs", "Runs"],
];
// configuration pages, tucked under one Settings entry
const SETTINGS: [View, string][] = [
  ["channels", "Channels"],
  ["sequences", "Sequences"],
  ["pid", "Control Diagrams"],
];

function SettingsMenu() {
  const view = useStore((s) => s.view);
  const setView = useStore((s) => s.setView);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const current = SETTINGS.find(([v]) => v === view);

  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("pointerdown", away);
    window.addEventListener("keydown", esc);
    return () => {
      window.removeEventListener("pointerdown", away);
      window.removeEventListener("keydown", esc);
    };
  }, [open]);

  return (
    <div className="nav-menu" ref={ref}>
      <button
        className={`nav-btn ${current ? "active" : ""}`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        Settings
        <svg className="nav-caret" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>
      {open && (
        <div className="nav-pop" role="menu">
          {SETTINGS.map(([v, label]) => (
            <button
              key={v}
              role="menuitem"
              className={`nav-pop-item ${view === v ? "active" : ""}`}
              onClick={() => {
                setView(v);
                setOpen(false);
              }}
            >
              {label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// annunciator colour per sequencer state
const SEQ_TONE: Record<string, string> = {
  LOADED: "info",
  ARMED: "warn",
  RUNNING: "ok",
  DONE: "ok",
  ABORTING: "bad",
  ABORTED: "bad",
  FAULT: "bad",
};

const pad = (n: number, w = 2) => String(Math.floor(n)).padStart(w, "0");
const hms = (s: number) => `${pad(s / 3600)}:${pad((s % 3600) / 60)}:${pad(s % 60)}`;
const mmss = (ms: number) => `${pad(ms / 60000)}:${pad((ms % 60000) / 1000)}.${pad((ms % 1000) / 10)}`;

// name, one-line description and the two colours of the preview dot
const THEMES: [ThemePref, string, string, string, string][] = [
  ["system", "System", "Follows the computer: Light or Night Blue", "#f6f7f9", "#0d1014"],
  ["light", "Light", "Bright, for daylight", "#ffffff", "#e6e9ee"],
  ["dark", "Night Blue", "Dark with a blue tint", "#0d1014", "#1c232b"],
  ["graphite", "Graphite", "Dark neutral grey", "#131314", "#282a2c"],
  ["mono", "Minimal", "Black and white, green = open, red = alarm", "#000000", "#ffffff"],
];

const THEME_ICONS: Record<ThemePref, React.ReactNode> = {
  mono: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="12" r="9" />
      <path d="M12 3a9 9 0 0 1 0 18z" fill="currentColor" stroke="none" />
    </svg>
  ),
  light: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
    </svg>
  ),
  system: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <rect x="3" y="4" width="18" height="12" rx="2" />
      <path d="M8 20h8M12 16v4" />
    </svg>
  ),
  dark: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z" />
    </svg>
  ),
  graphite: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <rect x="4" y="4" width="16" height="16" rx="3" />
      <path d="M4 10h16M10 10v10" />
    </svg>
  ),
};

function ThemeSwitch() {
  const [pref, setPref] = useState<ThemePref>(getThemePref);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const current = THEMES.find(([p]) => p === pref) ?? THEMES[0];

  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("pointerdown", away);
    window.addEventListener("keydown", esc);
    return () => {
      window.removeEventListener("pointerdown", away);
      window.removeEventListener("keydown", esc);
    };
  }, [open]);

  return (
    <div className="theme-menu" ref={ref}>
      <button
        type="button"
        className="icon-btn"
        title={`Theme: ${current[1]}`}
        aria-label={`Theme: ${current[1]}`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        {THEME_ICONS[pref]}
      </button>
      {open && (
        <div className="nav-pop" role="menu" aria-label="Theme">
          {THEMES.map(([p, name, hint, a, b]) => (
            <button
              key={p}
              type="button"
              role="menuitemradio"
              aria-checked={pref === p}
              className={`nav-pop-item theme-opt ${pref === p ? "active" : ""}`}
              onClick={() => {
                setThemePref(p);
                setPref(p);
                setOpen(false);
              }}
            >
              <span className="theme-swatch" style={{ "--sw-a": a, "--sw-b": b } as React.CSSProperties} />
              <span className="theme-opt-text">
                {name}
                <small>{hint}</small>
              </span>
              {pref === p && (
                <svg className="theme-opt-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round">
                  <path d="m5 12 5 5 9-10" />
                </svg>
              )}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

const BERLIN = new Intl.DateTimeFormat("de-DE", {
  timeZone: "Europe/Berlin",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
  timeZoneName: "short",
});

function MissionClock() {
  const seq = useStore((s) => s.seqStatus);
  const status = useStore((s) => s.status);
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const iv = setInterval(() => setNow(new Date()), 250);
    return () => clearInterval(iv);
  }, []);

  const state = seq?.state ?? status?.sequencer.state ?? "";

  // German time whatever the browser's zone; the label follows DST (MEZ / MESZ)
  const parts = BERLIN.formatToParts(now);
  const part = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  let cell = {
    cls: "",
    label: part("timeZoneName") || "MEZ",
    value: `${part("hour")}:${part("minute")}:${part("second")}`,
  };
  if (state === "RUNNING") cell = { cls: "t-plus", label: "T+ run", value: mmss(seq?.elapsed_ms ?? 0) };
  else if (state === "ABORTING") cell = { cls: "abort", label: "Abort", value: mmss(seq?.elapsed_ms ?? 0) };
  else if (state === "ARMED") cell = { cls: "armed", label: "Armed", value: "T− HOLD" };

  return (
    <div className="mission-clock" title="mission clock">
      <div className={`clock-cell ${cell.cls || "local"}`}>
        <span className="clock-label">{cell.label}</span>
        <span className="clock-value">{cell.value}</span>
      </div>
    </div>
  );
}

function Ann({
  k,
  v,
  tone = "",
  onClick,
  title,
}: {
  k: string;
  v: string;
  tone?: string;
  onClick?: () => void;
  title?: string;
}) {
  return (
    <button
      type="button"
      className={`ann ${tone} ${onClick ? "clickable" : ""}`}
      onClick={onClick}
      title={title}
      tabIndex={onClick ? 0 : -1}
    >
      <span className="led" />
      <span className="ann-key">{k}</span>
      <span className="ann-val">{v}</span>
    </button>
  );
}

export function StatusBar() {
  const status = useStore((s) => s.status);
  const seq = useStore((s) => s.seqStatus);
  const wsConnected = useStore((s) => s.wsConnected);
  const lastSeqAt = useStore((s) => s.lastSeqStatusAt);
  const editMode = useStore((s) => s.editMode);
  const setEditMode = useStore((s) => s.setEditMode);
  const toggleSidebar = useStore((s) => s.toggleSidebar);
  const dashboard = useStore((s) => s.dashboard);
  const view = useStore((s) => s.view);
  const setView = useStore((s) => s.setView);

  // no moving panels around under the operator during a test
  const layoutLocked = ["ARMED", "RUNNING", "ABORTING"].includes(seq?.state ?? "");
  const [connOpen, setConnOpen] = useState(false);
  const [recOpen, setRecOpen] = useState(false);
  // re-render each second for heartbeat-age evaluation
  const [, setNow] = useState(0);
  useEffect(() => {
    const iv = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(iv);
  }, []);

  const deviceOk = status?.device.connected ?? false;
  const hbFresh = wsConnected && Date.now() - lastSeqAt < 2000;
  const seqState = seq?.state ?? status?.sequencer.state ?? "—";
  const recording = status?.recording.active ?? false;
  const recStart = status?.recording.t_start;
  // elapsed time sits in the Rec indicator itself (ticks with the 1 s re-render)
  const recLabel = !recording ? "Off" : recStart ? hms(Math.max(0, Date.now() / 1000 - recStart)) : "On";
  const control = status?.control_enabled ?? false;
  const mode = status?.device.mode ?? "t7";
  // one indicator for the whole chain browser -> node -> T7
  const deviceLabel = !hbFresh
    ? "No link"
    : !deviceOk
      ? "Lost"
      : mode === "ethernet"
      ? (status?.device.ip ?? "Ethernet")
      : mode === "usb"
        ? "USB"
        : "Sim";

  const toggleControl = () =>
    setControlMode(!control).then(() => fetchStatus().then((s) => useStore.getState().setStatus(s)));

  return (
    <header className="statusbar">
      <button className="icon-btn" onClick={toggleSidebar} title="toggle sidebar" aria-label="toggle sidebar">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
          <rect x="3.5" y="4.5" width="17" height="15" rx="2" />
          <path d="M9 4.5v15" />
        </svg>
      </button>
      <div className="brand" title={status?.version ? `Software version ${status.version}` : undefined}>
        <span className="brand-name">
          Hopper <span className="brand-op">Operator</span>
        </span>
      </div>
      <nav className="nav">
        {NAV.map(([v, label]) => (
          <button key={v} className={`nav-btn ${view === v ? "active" : ""}`} onClick={() => setView(v)}>
            {label}
          </button>
        ))}
        <SettingsMenu />
      </nav>
      <span className="spacer" />
      <MissionClock />
      <div className="annunciators">
        <Ann
          k="T7"
          v={deviceLabel}
          tone={!hbFresh || !deviceOk ? "bad" : status?.device.sim ? "warn" : "ok"}
          onClick={() => setConnOpen(true)}
          title={
            !hbFresh
              ? "no live data from the node — connection settings"
              : !deviceOk
                ? "the node cannot reach the T7 — connection settings"
                : status?.device.sim
                  ? "simulator: no hardware — connection settings"
                  : "connection settings"
          }
        />
        <Ann k="Seq" v={seqState} tone={SEQ_TONE[seqState] ?? ""} />
        <Ann
          k="Rec"
          v={recLabel}
          tone={recording ? "rec" : ""}
          onClick={() => setRecOpen(true)}
          title={
            recording
              ? "Recording. Click to add a note or stop"
              : "Not recording. Starts by itself when a sequence is armed; click to start one by hand"
          }
        />
        <Ann
          k="Control"
          v={control ? "On" : "Off"}
          tone={control ? "warn" : ""}
          onClick={toggleControl}
          title={control ? "Control is on: valves can be switched and sequences armed — click to turn off" : "Control is off: valves and Arm are locked — click to turn on"}
        />
      </div>
      {(seqState === "ARMED" || seqState === "RUNNING") && (
        // always on screen while it matters, however the dashboard scrolls
        <button className="bar-abort" onClick={() => abortSequence().catch(() => {})} title="abort (also: Esc Esc)">
          Abort
        </button>
      )}
      {connOpen && <ConnectionModal onClose={() => setConnOpen(false)} />}
      {recOpen && <RecorderModal onClose={() => setRecOpen(false)} />}
      <ThemeSwitch />
      {view === "dashboard" &&
        dashboard &&
        (editMode ? (
          // one way out with the changes, one without
          <>
            <button
              className="btn"
              title="leave edit mode and drop the layout changes"
              onClick={() =>
                fetchDashboard(dashboard.name)
                  .then((d) => useStore.getState().setDashboard(d))
                  .catch(() => {})
                  .finally(() => setEditMode(false))
              }
            >
              Discard
            </button>
            <button
              className="btn primary"
              title="save this layout and leave edit mode"
              onClick={() =>
                saveDashboard(dashboard.name, dashboard)
                  .then(() => setEditMode(false))
                  .catch((e) => alert(String(e)))
              }
            >
              Save layout
            </button>
          </>
        ) : (
          <button
            className="icon-btn"
            onClick={() => setEditMode(true)}
            disabled={layoutLocked}
            title={layoutLocked ? "Layout is locked while a sequence is armed or running" : "Edit layout"}
            aria-label="Edit layout"
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
              <rect x="3.5" y="3.5" width="7" height="7" rx="1.5" />
              <rect x="13.5" y="3.5" width="7" height="4" rx="1.5" />
              <rect x="13.5" y="10.5" width="7" height="10" rx="1.5" />
              <rect x="3.5" y="13.5" width="7" height="7" rx="1.5" />
            </svg>
          </button>
        ))}
    </header>
  );
}
