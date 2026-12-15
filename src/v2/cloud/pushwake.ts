// A wake-up for the push of events to Cloud. runtime-api writes the events of a run (`POST /v1/work/:id/events`) and says so here; the Cloud link of the same process sends them at once, without waiting for its
// long poll to end. It carries no data: the events are in the database, and the link reads them there with its own cursor. A writer that forgets to say so is still found by the link's safety timer.
import { EventEmitter } from "node:events";

export const eventsWritten = new EventEmitter();
eventsWritten.setMaxListeners(0);

export function noteEventsWritten(): void {
  eventsWritten.emit("written");
}
