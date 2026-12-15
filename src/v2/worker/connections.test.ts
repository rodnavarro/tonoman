// The worker's side of Tonoman Cloud's connection routes for a turn (Cloud's design doc "turn routes for the CLI", item 1): the logins this person may use, a short-lived access
// token for one of them, and an ics feed. The turn token is the only credential; no secret reference and no refresh token ever comes back.
import { describe, it, expect, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createConnections } from "./connections";

const TOKEN = "tt1.eyJ2IjoxfQ.c2lnbmF0dXJl";
let server: Server | undefined;
afterEach(() => {
  server?.closeAllConnections();
  server?.close();
  server = undefined;
});

async function cloud(answers: Record<string, { status?: number; body?: unknown; text?: string }>) {
  const seen: { method: string; url: string; auth: string }[] = [];
  server = createServer((req, res) => {
    seen.push({ method: req.method ?? "", url: req.url ?? "", auth: String(req.headers.authorization) });
    const a = answers[`${req.method} ${req.url}`];
    if (!a) return (res.writeHead(404, { "content-type": "application/json" }), res.end(JSON.stringify({ error: "not_found", message: "no" })));
    if (a.text !== undefined) return (res.writeHead(a.status ?? 200, { "content-type": "text/calendar" }), res.end(a.text));
    res.writeHead(a.status ?? 200, { "content-type": "application/json" });
    res.end(JSON.stringify(a.body ?? {}));
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  return { api: `http://127.0.0.1:${(server!.address() as AddressInfo).port}`, seen };
}

describe("connections of a turn", () => {
  it("lists the logins of a kind with the turn token as the only credential", async () => {
    const c = await cloud({ "GET /v1/turn/connections?kind=plaud": { body: { connections: [{ kind: "plaud", alias: "u1", label: "Team Plaud", scope: "shared", status: "connected" }] } } });
    const list = await createConnections({ apiUrl: c.api + "/" }).list(TOKEN, "plaud");
    expect(list).toEqual([{ kind: "plaud", alias: "u1", label: "Team Plaud", scope: "shared", status: "connected" }]);
    expect(c.seen[0]).toMatchObject({ method: "GET", url: "/v1/turn/connections?kind=plaud", auth: `Bearer ${TOKEN}` });
  });
  it("an access token for one login: only {accessToken, expiresAt} are taken, whatever else is in the answer; the alias is encoded", async () => {
    const c = await cloud({ "POST /v1/turn/connections/google/a%2Fb/access-token": { body: { accessToken: "ya29.X", expiresAt: 1798761600000, refreshToken: "NEVER", secretRef: "NEVER" } } });
    const t = await createConnections({ apiUrl: c.api }).accessToken(TOKEN, "google", "a/b");
    expect(t).toEqual({ accessToken: "ya29.X", expiresAt: 1798761600000 });
    expect(JSON.stringify(t)).not.toContain("NEVER");
    expect(c.seen[0].auth).toBe(`Bearer ${TOKEN}`);
  });
  it("a Plaud login also gives its stored token set, and a refresh token is dropped even if one is sent; an expiry Cloud does not know is null; a login past its expiry (409) says it must be connected again", async () => {
    const c = await cloud({
      "POST /v1/turn/connections/plaud/u1/access-token": { body: { accessToken: "pl.X", expiresAt: null, token: { access_token: "pl.X", expires_at: 5, refresh_token: "NEVER" } } },
      "POST /v1/turn/connections/plaud/old/access-token": { status: 409, body: { error: "login_expired" } },
    });
    const conns = createConnections({ apiUrl: c.api });
    const t = await conns.accessToken(TOKEN, "plaud", "u1");
    expect(t).toEqual({ accessToken: "pl.X", expiresAt: null, token: { access_token: "pl.X", expires_at: 5 } });
    expect(JSON.stringify(t)).not.toContain("NEVER");
    const e = await conns.accessToken(TOKEN, "plaud", "old").catch((x) => x as Error);
    expect(e.message).toMatch(/login_expired/);
  });
  it("the address of Cloud may be given as a function, asked at each call (a v2 worker learns it from the turn that is running)", async () => {
    const c = await cloud({ "GET /v1/turn/connections?kind=plaud": { body: { connections: [] } } });
    let api = "";
    const conns = createConnections({ apiUrl: () => api });
    await expect(conns.list(TOKEN, "plaud")).rejects.toThrow(/Tonoman Cloud/); // none yet
    api = c.api;
    expect(await conns.list(TOKEN, "plaud")).toEqual([]);
  });
  it("an ics feed is the calendar text", async () => {
    const c = await cloud({ "GET /v1/turn/connections/ics/work/feed": { text: "BEGIN:VCALENDAR\nEND:VCALENDAR\n" } });
    expect(await createConnections({ apiUrl: c.api }).icsFeed(TOKEN, "work")).toContain("BEGIN:VCALENDAR");
  });
  it("a login that is not there, or not this person's, is the same 404: undefined, a state and not a fault; 401 is a fault with plain words", async () => {
    const c = await cloud({ "POST /v1/turn/connections/plaud/x/access-token": { status: 401, body: { error: "unauthorized", message: "bad token" } } });
    const conns = createConnections({ apiUrl: c.api });
    expect(await conns.accessToken(TOKEN, "plaud", "nobody")).toBeUndefined();
    expect(await conns.icsFeed(TOKEN, "nobody")).toBeUndefined();
    expect(await conns.list(TOKEN, "plaud")).toEqual([]);
    const e = await conns.accessToken(TOKEN, "plaud", "x").catch((x) => x as Error);
    expect(e).toBeInstanceOf(Error);
    expect(e.message).toMatch(/not allowed/);
    expect(e.message).not.toContain(TOKEN);
  });
  it("an answer without an access token, an address that is not Cloud's, and a Cloud that is down are plain errors with no token in them", async () => {
    const c = await cloud({ "POST /v1/turn/connections/plaud/y/access-token": { body: { expiresAt: 1 } } });
    const e1 = await createConnections({ apiUrl: c.api }).accessToken(TOKEN, "plaud", "y").catch((x) => x as Error);
    expect(e1.message).toMatch(/access token/);
    const e2 = await createConnections({ apiUrl: "http://127.0.0.1:1", timeoutMs: 2000 }).accessToken(TOKEN, "plaud", "y").catch((x) => x as Error);
    expect(e2.message).toMatch(/could not be reached/);
    expect(e2.message).not.toContain(TOKEN);
    await expect(createConnections({ apiUrl: "" }).list(TOKEN, "plaud")).rejects.toThrow(/Tonoman Cloud/);
  });
});
