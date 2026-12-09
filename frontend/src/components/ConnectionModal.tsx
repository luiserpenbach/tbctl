import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { post } from "../api";

interface ConnInfo {
  mode: "sim" | "usb" | "ethernet";
  ip: string;
  connected: boolean;
  sim: boolean;
  last_error: string | null;
  stream: { running: boolean; scan_rate_hz: number; sample_count: number };
  device: { serial?: number; firmware?: number; temp_degc?: number; error?: string };
  interpreter: { version?: number; expected?: number; ok?: boolean; outdated?: boolean; error?: string };
  watchdog_enabled: boolean | null;
  watchdog_timeout_s: number;
  // start-up default from channels.yaml
  default: { connection: string; ip: string };
  // only in the answer to a switch
  default_saved?: { saved: boolean; error?: string };
}

const MODE_NAME = { sim: "Simulator", usb: "USB", ethernet: "Ethernet" } as const;

export function ConnectionModal({ onClose }: { onClose: () => void }) {
  const [info, setInfo] = useState<ConnInfo | null>(null);
  const [ip, setIp] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");

  const refresh = () =>
    fetch("/api/connection")
      .then((r) => r.json())
      .then((i: ConnInfo) => {
        setInfo(i);
        if (!ip) setIp(i.ip);
      })
      .catch((e) => setMsg(String(e)));

  useEffect(() => {
    refresh();
    const iv = setInterval(refresh, 2000);
    return () => clearInterval(iv);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const doSwitch = async (mode: "sim" | "usb" | "ethernet") => {
    setBusy(true);
    setMsg(`Switching to ${MODE_NAME[mode]}…`);
    try {
      const r = await post<ConnInfo>("/api/connection", { mode, ip: mode === "ethernet" ? ip : null });
      const saved = r.default_saved;
      setMsg(
        `Now on ${MODE_NAME[mode]}.` +
          (saved?.saved
            ? " Saved as the start-up default."
            : saved?.error
              ? ` Not saved as the start-up default: ${saved.error}`
              : ""),
      );
    } catch (e) {
      setMsg(String(e).replace(/^Error: /, ""));
    } finally {
      setBusy(false);
      refresh();
    }
  };

  const doDeploy = async () => {
    setBusy(true);
    setMsg("Deploying sequencer.lua…");
    try {
      const r = (await post("/api/connection/deploy-lua")) as { interp_version: number };
      setMsg(`Deployed sequencer.lua (version ${r.interp_version}). Watchdog armed.`);
    } catch (e) {
      setMsg(String(e).replace(/^Error: /, ""));
    } finally {
      setBusy(false);
      refresh();
    }
  };

  const row = (k: string, v: React.ReactNode) => (
    <div className="modal-row" style={{ justifyContent: "space-between" }}>
      <span style={{ color: "var(--text-dim)" }}>{k}</span>
      <span style={{ fontFamily: "var(--mono)" }}>{v}</span>
    </div>
  );

  // portalled to <body>: the status bar's backdrop-filter would otherwise be
  // the containing block of the fixed overlay and pin the dialog to the top
  return createPortal(
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-title">Connection</div>
        {info && (
          <>
            {row("Connected via", info.mode === "ethernet" ? `Ethernet ${info.ip}` : MODE_NAME[info.mode])}
            {row(
              "Device",
              info.device.error
                ? `not reachable: ${info.device.error.slice(0, 60)}`
                : `T7 #${info.device.serial}, firmware ${info.device.firmware}, ${info.device.temp_degc} °C`,
            )}
            {row(
              "Sequencer script",
              info.interpreter.error
                ? "unknown"
                : info.interpreter.outdated
                  ? `version ${info.interpreter.version}: works, but confirmation steps need version ${info.interpreter.expected} (deploy below)`
                  : info.interpreter.ok
                    ? `version ${info.interpreter.version}, ok`
                  : `version ${info.interpreter.version}, needs version ${info.interpreter.expected}`,
            )}
            {row(
              "Watchdog",
              `${info.watchdog_timeout_s} s, ${info.watchdog_enabled === null ? "state unknown" : info.watchdog_enabled ? "armed" : "not armed"}`,
            )}
            {row(
              "Data stream",
              info.stream.running ? `running at ${info.stream.scan_rate_hz} Hz` : "stopped",
            )}
            {row(
              "Start-up default",
              info.default.connection === "ethernet"
                ? `Ethernet ${info.default.ip}`
                : info.default.connection.toUpperCase(),
            )}
            <hr style={{ border: "none", borderTop: "1px solid var(--border)", width: "100%" }} />
            <div className="modal-row">
              <button
                className={`btn ${info.mode === "sim" ? "active" : ""}`}
                disabled={busy}
                onClick={() => doSwitch("sim")}
              >
                Simulator
              </button>
              <button
                className={`btn ${info.mode === "usb" ? "active" : ""}`}
                disabled={busy}
                onClick={() => doSwitch("usb")}
              >
                USB
              </button>
              <button
                className={`btn ${info.mode === "ethernet" ? "active" : ""}`}
                disabled={busy}
                onClick={() => doSwitch("ethernet")}
              >
                Ethernet
              </button>
              <input
                className="modal-input"
                style={{ width: 120 }}
                value={ip}
                onChange={(e) => setIp(e.target.value)}
                placeholder="Device IP"
                aria-label="Device IP for Ethernet"
              />
            </div>
            <div className="sq-hint">
              USB and Ethernet are remembered for the next start, the simulator is not. Switching
              needs: sequencer idle, no recording, control mode off.
            </div>
            <div className="modal-row">
              <button className="btn" disabled={busy || info.sim} onClick={doDeploy}>
                Deploy sequencer.lua + arm watchdog
              </button>
            </div>
            <div className="sq-hint">The watchdog time is set in channels.yaml.</div>
          </>
        )}
        {msg && <div className="ch-msg">{msg}</div>}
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
