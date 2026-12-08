// Wall-clock formatting, always German time (same zone as the status bar).

const DATE_TIME = new Intl.DateTimeFormat("de-DE", {
  timeZone: "Europe/Berlin",
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});
const TIME = new Intl.DateTimeFormat("de-DE", {
  timeZone: "Europe/Berlin",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

/** epoch seconds -> "07.12.2026, 14:03:22" */
export const fmtDateTime = (epochS: number) => DATE_TIME.format(new Date(epochS * 1000));
/** epoch seconds -> "14:03:22" */
export const fmtTime = (epochS: number) => TIME.format(new Date(epochS * 1000));

/** seconds -> "1 h 02 min", "3 min 07 s", "12.4 s" */
export function fmtDuration(s: number): string {
  if (!Number.isFinite(s) || s < 0) return "—";
  if (s < 60) return `${s.toFixed(1)} s`;
  const m = Math.floor(s / 60);
  const pad = (n: number) => String(n).padStart(2, "0");
  if (m < 60) return `${m} min ${pad(Math.floor(s % 60))} s`;
  return `${Math.floor(m / 60)} h ${pad(m % 60)} min`;
}

/** run ids are `YYYYMMDD-HHMMSS-name`: the name part */
export const runName = (runId: string) => /^\d{8}-\d{6}-(.*)$/.exec(runId)?.[1] ?? runId;
