import { useState } from "react";
import { fetchDashboard, fetchDashboards, post } from "../api";
import { useStore } from "../store";

async function del(url: string) {
  const r = await fetch(url, { method: "DELETE" });
  if (!r.ok) throw new Error(`${url}: ${r.status} ${await r.text()}`);
  return r.json();
}

const ICON = { viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round" } as const;
const NAME_RE = /^[a-zA-Z0-9_-]+$/;

export function DashboardTabs() {
  const dashboards = useStore((s) => s.dashboards);
  const dashboard = useStore((s) => s.dashboard);
  const setDashboard = useStore((s) => s.setDashboard);
  const setDashboards = useStore((s) => s.setDashboards);
  const editMode = useStore((s) => s.editMode);

  const open = async (name: string) => {
    setDashboard(await fetchDashboard(name));
    localStorage.setItem("tbctl.dashboard", name);
  };

  const create = async (copyFrom?: string) => {
    const name = prompt(copyFrom ? `duplicate ${copyFrom} as:` : "new dashboard name:");
    if (!name || !/^[a-zA-Z0-9_-]+$/.test(name)) {
      if (name) alert("name must be [a-zA-Z0-9_-]+");
      return;
    }
    const base = copyFrom
      ? await fetchDashboard(copyFrom)
      : { name, grid: { cols: 12, row_height_px: 40 }, panels: [] };
    await post(`/api/dashboards/${name}`, { ...base, name });
    setDashboards((await fetchDashboards()).dashboards);
    await open(name);
  };

  // rename = save under the new name, then delete the old file. The copy on
  // screen is used for the open dashboard, so unsaved layout edits come along.
  const [renaming, setRenaming] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const startRename = (name: string) => {
    setRenaming(name);
    setDraft(name);
  };
  const commitRename = async () => {
    const from = renaming;
    const to = draft.trim();
    setRenaming(null);
    if (!from || !to || to === from) return;
    if (!NAME_RE.test(to)) return alert("Use letters, digits, - and _ only (no spaces).");
    if (dashboards.includes(to)) return alert(`A dashboard named ${to} already exists.`);
    try {
      const body = dashboard?.name === from ? dashboard : await fetchDashboard(from);
      await post(`/api/dashboards/${to}`, { ...body, name: to });
      await del(`/api/dashboards/${from}`);
      setDashboards((await fetchDashboards()).dashboards);
      if (dashboard?.name === from) await open(to);
    } catch (e) {
      alert(String(e));
      setDashboards((await fetchDashboards()).dashboards);
    }
  };

  const remove = async (name: string) => {
    if (!confirm(`delete dashboard ${name}?`)) return;
    try {
      await del(`/api/dashboards/${name}`);
    } catch (e) {
      alert(String(e));
      return;
    }
    const rest = (await fetchDashboards()).dashboards;
    setDashboards(rest);
    if (dashboard?.name === name && rest.length) await open(rest[0]);
  };

  return (
    <div className="dash-tabs">
      {dashboards.map((name) => (
        <span
          key={name}
          className={`dash-tab ${dashboard?.name === name ? "active" : ""}`}
          onClick={() => renaming !== name && open(name)}
          onDoubleClick={() => editMode && startRename(name)}
          title={editMode ? "double-click to rename" : undefined}
        >
          {renaming === name ? (
            <input
              className="tab-rename"
              autoFocus
              value={draft}
              size={Math.max(6, draft.length + 1)}
              onChange={(e) => setDraft(e.target.value)}
              onFocus={(e) => e.target.select()}
              onClick={(e) => e.stopPropagation()}
              onBlur={commitRename}
              onKeyDown={(e) => {
                if (e.key === "Enter") e.currentTarget.blur();
                if (e.key === "Escape") setRenaming(null);
              }}
            />
          ) : (
            name
          )}
          {editMode && renaming !== name && (
            <span className="tab-tools">
              <button
                className="panel-btn"
                title="rename dashboard"
                onClick={(e) => {
                  e.stopPropagation();
                  startRename(name);
                }}
              >
                <svg {...ICON}>
                  <path d="M12 20h9" />
                  <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z" />
                </svg>
              </button>
              {dashboards.length > 1 && (
                <button
                  className="panel-btn danger"
                  title="delete dashboard"
                  onClick={(e) => {
                    e.stopPropagation();
                    remove(name);
                  }}
                >
                  <svg {...ICON} strokeWidth={2.2}>
                    <path d="M6 6l12 12M18 6 6 18" />
                  </svg>
                </button>
              )}
            </span>
          )}
        </span>
      ))}
      {editMode && (
        <>
          <span className="tab-sep" />
          <button className="panel-btn" title="new dashboard" onClick={() => create()}>
            <svg {...ICON} strokeWidth={2.2}>
              <path d="M12 5v14M5 12h14" />
            </svg>
          </button>
          {dashboard && (
            <button className="panel-btn" title="duplicate this dashboard" onClick={() => create(dashboard.name)}>
              <svg {...ICON}>
                <rect x="9" y="9" width="11" height="11" rx="2" />
                <path d="M5 15V6a2 2 0 0 1 2-2h9" />
              </svg>
            </button>
          )}
        </>
      )}
    </div>
  );
}
