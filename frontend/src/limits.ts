// Limits that apply right now, for colouring live values anywhere on the
// dashboard: the preconditions while a sequence is loaded (go / no-go for
// arming), the watched abort conditions while it is armed or running.
// Kept outside React: values are restyled at 10 Hz without re-rendering.

export interface Limit {
  tag: string;
  min?: number | null;
  max?: number | null;
}

export type LimitState = "ok" | "near" | "out";

let current: Limit[] = [];
let byTag = new Map<string, Limit[]>();

export function setLimits(limits: Limit[]): void {
  current = limits;
  byTag = new Map();
  for (const l of limits) byTag.set(l.tag, [...(byTag.get(l.tag) ?? []), l]);
}

export const activeLimits = (): Limit[] => current;

/** Where a value stands against one limit. "near" = within 10 % of the limit. */
export function checkLimit(v: number, l: Limit): LimitState {
  if ((l.min != null && v < l.min) || (l.max != null && v > l.max)) return "out";
  const span =
    l.min != null && l.max != null ? l.max - l.min : Math.abs((l.max ?? l.min ?? 0) as number);
  const margin = 0.1 * span;
  if (margin > 0 && ((l.min != null && v < l.min + margin) || (l.max != null && v > l.max - margin)))
    return "near";
  return "ok";
}

/** Worst state of a channel against every limit that applies to it now. */
export function limitState(tag: string, v: number | null): LimitState | null {
  const ls = byTag.get(tag);
  if (!ls || v === null) return null;
  let worst: LimitState = "ok";
  for (const l of ls) {
    const s = checkLimit(v, l);
    if (s === "out") return "out";
    if (s === "near") worst = "near";
  }
  return worst;
}

/** Set `lim-out` / `lim-near` on an element (or clear both). */
export function paintLimit(el: HTMLElement, state: LimitState | null): void {
  el.classList.toggle("lim-out", state === "out");
  el.classList.toggle("lim-near", state === "near");
}

export const limitText = (l: Limit) =>
  [l.min != null ? `min ${l.min}` : "", l.max != null ? `max ${l.max}` : ""].filter(Boolean).join(", ");
