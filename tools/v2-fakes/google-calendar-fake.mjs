// TEST ONLY. NEVER RUN ON A SHARED NETWORK: the control routes below have no authentication.
// A fake of the Google Calendar API (events list), for the stack proof of the Google path, as plaud-fake.mjs is for Plaud. No dependencies: `node google-calendar-fake.mjs`.
// Env: PORT (default 8401), HOST (default 127.0.0.1: this machine only). For a stack, bind it to the address of the container network's gateway (for podman, the gateway of the stack's network, for example `podman network inspect <net>`),
// or run it as a container IN the stack's network and keep the port unpublished. Never 0.0.0.0 on a machine with a LAN: the control routes have no authentication (the fake says so on the error output when it is asked to).
// The worker points at it with GOOGLE_CALENDAR_API_BASE=<base>/calendar/v3 (src/worker/googlecal.ts). Any non-empty bearer token is accepted, as the worker gets its access token from Cloud.
//
// What the worker calls:
//   GET /calendar/v3/calendars/<id>/events?timeMin&timeMax&singleEvents=true&orderBy=startTime&maxResults&pageToken
//        -> {kind, items: [event], nextPageToken?}  the events that overlap [timeMin, timeMax), by start time, in pages of at most maxResults (and the fake's pageSize)
//        No bearer token -> 401 {error: {code: 401, status: "UNAUTHENTICATED"}}, as Google answers.
// What Cloud may call, if its Google refresh is pointed at the fake (optional):
//   POST /token (form) grant_type=refresh_token, refresh_token, client_id[, client_secret] -> {access_token, expires_in: 3600, token_type: "Bearer"}
// Control (for a test):
//   POST /__add    {summary?, start, end, allDay?, status?, attendees?, location?}  adds an event (start and end are ISO times, or dates "YYYY-MM-DD" for allDay)
//   POST /__config {pageSize}   how many events a page holds at most (default 250)
//   POST /__fail   {status}     answers every list with that status (Google's error body) while it is not 0
//   POST /__reset               back to the seed
//   GET  /__state               {events, requests, pageSize, fail}
// The seed (around now): a timed meeting with one attendee, the owner and a room (that the worker leaves out); a cancelled event; an untitled one; an all-day holiday today; a three-day all-day out of office.
import * as http from "node:http";

const PORT = Number(process.env.PORT ?? 8401);
const HOST = process.env.HOST || "127.0.0.1"; // a blank HOST (an empty line in a compose file) is the default too, never every interface
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const dateOf = (ms) => new Date(ms).toISOString().slice(0, 10);

function seed() {
  const now = Date.now();
  const today = Date.parse(dateOf(now) + "T00:00:00Z");
  const timed = (id, summary, from, to, extra = {}) => ({ id, iCalUID: `${id}@fake.test`, summary, status: "confirmed", start: { dateTime: new Date(from).toISOString() }, end: { dateTime: new Date(to).toISOString() }, ...extra });
  return [
    timed("e1", "Weekly sync (fake)", now + HOUR, now + 2 * HOUR, {
      location: "Room 4",
      attendees: [
        { email: "me@example.test", displayName: "Me Fake", self: true },
        { email: "ben@example.test", displayName: "Ben Fake" },
        { email: "room-4@resource.calendar.google.com", displayName: "Room 4", resource: true },
      ],
    }),
    timed("e2", "Cancelled (fake)", now + 3 * HOUR, now + 4 * HOUR, { status: "cancelled" }),
    timed("e3", "   ", now + 5 * HOUR, now + 6 * HOUR),
    { id: "e4", iCalUID: "e4@fake.test", summary: "Holiday (fake)", status: "confirmed", start: { date: dateOf(today) }, end: { date: dateOf(today + DAY) } },
    { id: "e5", iCalUID: "e5@fake.test", summary: "Out of office (fake)", status: "confirmed", start: { date: dateOf(today) }, end: { date: dateOf(today + 3 * DAY) } },
  ];
}

let events = seed();
let pageSize = 250;
let fail = 0;
let requests = 0;
let counter = 0;
let nextId = 100;

const startOf = (e) => Date.parse(e.start.dateTime ?? `${e.start.date}T00:00:00Z`);
const endOf = (e) => Date.parse(e.end.dateTime ?? `${e.end.date}T00:00:00Z`);

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://fake");
  const send = (status, body) => (res.writeHead(status, { "content-type": "application/json" }), res.end(JSON.stringify(body)));
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    if (req.method === "GET" && /^\/calendar\/v3\/calendars\/[^/]+\/events$/.test(url.pathname)) {
      requests++;
      const auth = String(req.headers.authorization ?? "");
      if (!/^Bearer \S+/.test(auth)) return send(401, { error: { code: 401, message: "Request had invalid authentication credentials.", status: "UNAUTHENTICATED" } });
      if (fail) return send(fail, { error: { code: fail, message: "A failure that the test asked for.", status: "FAILED" } });
      const min = Date.parse(url.searchParams.get("timeMin") ?? "");
      const max = Date.parse(url.searchParams.get("timeMax") ?? "");
      const size = Math.max(1, Math.min(Number(url.searchParams.get("maxResults") ?? 250) || 250, pageSize));
      const from = Number(url.searchParams.get("pageToken") ?? 0) || 0;
      const inWindow = events.filter((e) => (!Number.isFinite(max) || startOf(e) < max) && (!Number.isFinite(min) || endOf(e) > min)).sort((a, b) => startOf(a) - startOf(b) || a.id.localeCompare(b.id));
      const page = inWindow.slice(from, from + size);
      return send(200, { kind: "calendar#events", items: page, ...(from + size < inWindow.length ? { nextPageToken: String(from + size) } : {}) });
    }
    if (req.method === "POST" && url.pathname === "/token") {
      const f = new URLSearchParams(raw);
      if (f.get("grant_type") !== "refresh_token" || !f.get("refresh_token")) return send(400, { error: "invalid_request" });
      counter++;
      return send(200, { access_token: `fake-google-access-${counter}`, expires_in: 3600, token_type: "Bearer" });
    }
    let b = {};
    try {
      b = raw ? JSON.parse(raw) : {};
    } catch {
      return send(400, { error: "bad json" });
    }
    if (req.method === "POST" && url.pathname === "/__add") {
      const allDay = b.allDay === true;
      const e = {
        id: `x${nextId++}`,
        iCalUID: `x${nextId}@fake.test`,
        summary: b.summary ?? "Added (fake)",
        status: b.status ?? "confirmed",
        ...(b.location ? { location: b.location } : {}),
        ...(b.attendees ? { attendees: b.attendees } : {}),
        start: allDay ? { date: b.start } : { dateTime: new Date(b.start).toISOString() },
        end: allDay ? { date: b.end } : { dateTime: new Date(b.end).toISOString() },
      };
      events.push(e);
      return send(200, e);
    }
    if (req.method === "POST" && url.pathname === "/__config") {
      pageSize = Math.max(1, Number(b.pageSize) || 250);
      return send(200, { pageSize });
    }
    if (req.method === "POST" && url.pathname === "/__fail") {
      fail = Number(b.status) || 0;
      return send(200, { fail });
    }
    if (req.method === "POST" && url.pathname === "/__reset") {
      events = seed();
      pageSize = 250;
      fail = 0;
      requests = 0;
      return send(200, { events: events.length });
    }
    if (req.method === "GET" && url.pathname === "/__state") return send(200, { events, requests, pageSize, fail });
    send(404, { error: "not found" });
  });
});
server.listen(PORT, HOST, () => {
  process.stderr.write(`google calendar fake listening on ${HOST}:${PORT}\n`);
  if (HOST === "0.0.0.0" || HOST === "::") process.stderr.write("WARNING: the fake listens on every interface and its control routes have no authentication: bind it to the stack network's gateway address instead\n");
});
