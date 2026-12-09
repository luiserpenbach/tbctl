import { useEffect } from "react";
import { fetchEvents } from "../api";
import { eventDetail, eventText } from "../eventtext";
import { useStore } from "../store";
import { fmtTime } from "../timefmt";
import type { EventRecord } from "../types";

const ALARM_EVENTS = new Set([
  "seq_abort_commanded",
  "seq_load_failed",
  "seq_verify_failed",
  "redline_tripped",
  "confirm_timeout",
  "lua_not_running",
]);
// a normal end of a sequence is not an alarm
const isAlarm = (e: EventRecord) =>
  ALARM_EVENTS.has(e.event) || (e.event === "seq_terminal" && e.state !== "DONE");

export function EventFeed() {
  const events = useStore((s) => s.events);
  const setEvents = useStore((s) => s.setEvents);

  useEffect(() => {
    fetchEvents(50)
      .then((r) => setEvents(r.events))
      .catch(() => {});
  }, [setEvents]);

  return (
    <div className="event-feed">
      <div className="event-title">Events</div>
      {events.length === 0 && <div className="event-row dim">no events yet</div>}
      {events.slice(0, 30).map((e, i) => (
        <div key={`${e.time}-${i}`} className={`event-row ${isAlarm(e) ? "alarm" : ""}`}>
          <span className="event-time">{fmtTime(e.time)}</span>
          <span className="event-text" title={eventDetail(e)}>
            {eventText(e)}
          </span>
        </div>
      ))}
    </div>
  );
}
