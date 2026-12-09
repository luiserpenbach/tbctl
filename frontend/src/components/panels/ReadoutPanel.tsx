import { useMemo } from "react";
import { buffers } from "../../databuf";
import { limitState, paintLimit } from "../../limits";
import { useStore } from "../../store";
import { isReadable, type PanelConfig } from "../../types";
import { LiveValue } from "../LiveValue";

// The few numbers that matter during a test, large enough to read from
// across the room. Coloured like Live Values: amber near an active limit,
// red outside it, grey when the channel stops updating.

function globToRegex(glob: string): RegExp {
  const esc = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${esc}$`);
}

// keep four significant figures at most: 0.02, 12.4, 250
const fmt = (v: number | null) =>
  v === null ? "—" : Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 10 ? v.toFixed(1) : v.toFixed(2);

const restyle = (tag: string) => (el: HTMLSpanElement, v: number | null) => {
  const tile = el.closest<HTMLElement>(".readout");
  if (!tile) return;
  tile.classList.toggle("stale", buffers.isStale(tag));
  paintLimit(tile, limitState(tag, v));
};

export function ReadoutPanel({ panel }: { panel: PanelConfig }) {
  const channels = useStore((s) => s.channels);
  const tiles = useMemo(() => {
    const inputs = channels.filter(isReadable);
    // in the order the panel lists them
    return panel.channels.flatMap((pat) => {
      const re = globToRegex(pat);
      return inputs.filter((c) => re.test(c.tag));
    });
  }, [channels, panel.channels]);

  if (tiles.length === 0) return <div className="placeholder">No channels selected</div>;
  return (
    <div className="readouts">
      {tiles.map((c) => (
        <div className="readout" key={c.tag} title={c.tag}>
          <span className="readout-name">{c.name || c.tag}</span>
          <span className="readout-val">
            <LiveValue tag={c.tag} format={fmt} onUpdate={restyle(c.tag)} />
            <span className="readout-unit">{c.unit}</span>
          </span>
        </div>
      ))}
    </div>
  );
}
