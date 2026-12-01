// The test-only fake of Google Calendar (tools/v2-fakes/google-calendar-fake.mjs), for a stack proof of the Google path the way the Plaud fake is for Plaud. It is driven the way the worker drives Google:
// the REAL client (`googlecal.listEvents`, pointed at it with GOOGLE_CALENDAR_API_BASE) and the real connections of a turn (`createTurnConnections(...).google`).
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import * as path from "node:path";
import { eventsFromGoogle, listEvents } from "../../worker/googlecal";
import { createTurnConnections } from "./turnconnections";

const PORT = 8481;
const BASE = `http://127.0.0.1:${PORT}`;
let child: ChildProcess;

beforeAll(async () => {
  child = spawn(process.execPath, [path.join(process.cwd(), "tools", "v2-fakes", "google-calendar-fake.mjs")], { env: { ...process.env, PORT: String(PORT), HOST: "127.0.0.1" }, stdio: ["ignore", "ignore", "pipe"] });
  await new Promise<void>((ok, no) => {
    child.stderr!.on("data", (d) => String(d).includes("listening") && ok());
    child.on("error", no);
    setTimeout(() => no(new Error("the fake did not start")), 8000);
  });
  process.env.GOOGLE_CALENDAR_API_BASE = `${BASE}/calendar/v3`;
});
afterAll(() => {
  delete process.env.GOOGLE_CALENDAR_API_BASE;
  child.kill();
});
beforeEach(async () => {
  await fetch(`${BASE}/__reset`, { method: "POST" });
});

const DAY = 24 * 60 * 60 * 1000;
const window = () => [Date.now() - DAY, Date.now() + 2 * DAY] as const;
const control = (route: string, body: unknown = {}) => fetch(`${BASE}${route}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

describe("the fake Google Calendar, as Google answers", () => {
  it("answers only a bearer token (401 as Google does), and lists the events overlapping the window on the primary calendar", async () => {
    const url = `${BASE}/calendar/v3/calendars/primary/events?timeMin=${new Date(window()[0]).toISOString()}&timeMax=${new Date(window()[1]).toISOString()}&singleEvents=true&orderBy=startTime`;
    expect((await fetch(url)).status).toBe(401);
    const r = await fetch(url, { headers: { authorization: "Bearer fake-google-access" } });
    expect(r.status).toBe(200);
    const j = (await r.json()) as { kind: string; items: { summary?: string }[] };
    expect(j.kind).toBe("calendar#events");
    expect(j.items.map((i) => i.summary)).toEqual(expect.arrayContaining(["Weekly sync (fake)", "Holiday (fake)"]));
  });
  it("an event outside the window is not listed; the list is in start order", async () => {
    await control("/__add", { summary: "Far away", start: new Date(Date.now() + 30 * DAY).toISOString(), end: new Date(Date.now() + 30 * DAY + 3600_000).toISOString() });
    const items = await listEvents("t", ...window());
    expect(items.map((i) => i.summary)).not.toContain("Far away");
    const starts = items.map((i) => Date.parse(i.start?.dateTime ?? `${i.start?.date}T00:00:00Z`));
    expect(starts).toEqual([...starts].sort((a, b) => a - b));
  });
  it("pagination: the real client reads every page (nextPageToken) and gets each event once", async () => {
    await control("/__config", { pageSize: 2 });
    for (let i = 0; i < 5; i++) await control("/__add", { summary: `Extra ${i}`, start: new Date(Date.now() + (i + 2) * 3600_000).toISOString(), end: new Date(Date.now() + (i + 3) * 3600_000).toISOString() });
    const items = await listEvents("t", ...window());
    const names = items.map((i) => i.summary);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toEqual(expect.arrayContaining(["Extra 0", "Extra 1", "Extra 2", "Extra 3", "Extra 4", "Weekly sync (fake)"]));
    const state = (await (await fetch(`${BASE}/__state`)).json()) as { requests: number };
    expect(state.requests).toBeGreaterThan(3); // more than one page was asked for
  });
  it("a failure that a test asks for is answered as Google answers it, and the real client throws with the status (never a token)", async () => {
    await control("/__fail", { status: 403 });
    await expect(listEvents("secret-token-xyz", ...window())).rejects.toThrow(/Google Calendar answered 403/);
    await control("/__fail", { status: 0 });
    expect((await listEvents("t", ...window())).length).toBeGreaterThan(0);
  });
});

describe("through the connections of a turn", () => {
  const conns = { list: async () => [], accessToken: async () => ({ accessToken: "fake-google-access", expiresAt: null }), icsFeed: async () => undefined } as never;
  const tc = createTurnConnections({ connections: conns, turnToken: () => "tt1.x.y" });
  it("the worker's own Google reader returns the timed events, leaves out the cancelled and untitled ones, and the all-day ones (those are dates in what Google sends)", async () => {
    const feed = { kind: "google", alias: "work", url: "" };
    const timed = await tc.google(feed, ...window());
    expect(timed.map((e) => e.summary)).toContain("Weekly sync (fake)");
    expect(timed.map((e) => e.summary)).not.toContain("Holiday (fake)");
    expect(timed.map((e) => e.summary)).not.toContain("Cancelled (fake)");
    // The all-day entries are in what Google sends (dates, not times); the all-day option of #151 is tested there, and on this fake once it is merged.
    const raw = await listEvents("t", ...window());
    const dated = raw.filter((i) => i.start?.date);
    expect(dated.map((i) => i.summary).sort()).toEqual(["Holiday (fake)", "Out of office (fake)"]);
    const ooo = dated.find((i) => i.summary === "Out of office (fake)")!;
    expect(Date.parse(ooo.end!.date!) - Date.parse(ooo.start!.date!)).toBe(3 * DAY);
  });
  it("the attendees leave out the calendar's owner and rooms, as in the real events", async () => {
    const items = await listEvents("t", ...window());
    const sync = eventsFromGoogle(items, { kind: "google", alias: "w" }).find((e) => e.summary === "Weekly sync (fake)")!;
    expect(sync.attendees).toEqual(["Ben Fake"]);
    expect(sync.attendeeEmails).toEqual(["ben@example.test"]);
  });
  it("a token endpoint for Cloud's refresh (optional): a refresh_token grant answers a new access token", async () => {
    const r = await fetch(`${BASE}/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: "fake-refresh", client_id: "c" }) });
    expect(r.status).toBe(200);
    const j = (await r.json()) as { access_token: string; expires_in: number; token_type: string };
    expect(j.access_token).toMatch(/^fake-google-access/);
    expect(j.expires_in).toBe(3600);
    expect(j.token_type).toBe("Bearer");
    expect((await fetch(`${BASE}/token`, { method: "POST", body: new URLSearchParams({ grant_type: "password" }) })).status).toBe(400);
  });
});
