// The credentials of the worker's tools in a v2 turn come from Tonoman Cloud's connection routes with the turn token (turnconnections.ts), never from the registry with a pool credential.
import { describe, it, expect } from "vitest";
import { createTurnConnections } from "./turnconnections";
import type { createConnections } from "./connections";
import type { CalendarChoice } from "../../worker/localtools";

type Conns = ReturnType<typeof createConnections>;
const TT = "tt1.eyJ2IjoxfQ.c2ln";

/** A fake of the connections client, and the turn token it was asked with. */
function fake(o: { list?: Record<string, { kind: string; alias: string; label: string; scope: "mine" | "shared"; status: string }[]>; tokens?: Record<string, unknown>; ics?: Record<string, string>; fail?: Record<string, Error> }) {
  const asked: string[] = [];
  const conns: Conns = {
    list: async (token, kind) => (asked.push(`list ${kind} ${token}`), o.list?.[kind] ?? []),
    accessToken: async (token, kind, alias) => {
      asked.push(`token ${kind}/${alias} ${token}`);
      const e = o.fail?.[`${kind}/${alias}`];
      if (e) throw e;
      return o.tokens?.[`${kind}/${alias}`] as never;
    },
    icsFeed: async (token, alias) => (asked.push(`ics ${alias} ${token}`), o.ics?.[alias]),
  };
  return { conns, asked };
}
const withTurn = <T>(token: string | undefined, fn: () => Promise<T>) => fn(); // the token is given to the functions below by `turnToken`

const logins = [
  { kind: "plaud", alias: "u-ana", label: "mine", scope: "mine" as const, status: "connected" },
  { kind: "plaud", alias: "u-team", label: "Team Plaud", scope: "shared" as const, status: "connected" },
];

describe("plaud credentials for a login", () => {
  it("an OAuth login: the access token from Cloud, used as it is, with no store (cliAgent only names the path)", async () => {
    const f = fake({ list: { plaud: logins }, tokens: { "plaud/u-ana": { accessToken: "pl.A", expiresAt: 5, token: { access_token: "pl.A", expires_at: 5 } } } });
    const c = createTurnConnections({ connections: f.conns, turnToken: () => TT });
    expect(await c.plaudCreds("ana", { label: "mine", user: "UANA" })).toEqual({ tokenJson: "", cliAgent: "ana", accessToken: "pl.A" });
    expect(f.asked).toEqual([`list plaud ${TT}`, `token plaud/u-ana ${TT}`]);
  });
  it("a captured bearer (the old 24 h login): its stored JSON is the token JSON, as before", async () => {
    const stored = { authorization: "bearer X", "x-device-id": "d1" };
    const f = fake({ list: { plaud: logins }, tokens: { "plaud/u-team": { accessToken: "X", expiresAt: null, token: stored } } });
    const c = createTurnConnections({ connections: f.conns, turnToken: () => TT });
    expect(await c.plaudCreds("ana", { label: "Team Plaud", secretRef: "plaud.tokens" })).toEqual({ tokenJson: JSON.stringify(stored) });
  });
  it("the label is found whatever its case; the voice flow's own 'shared' login is the one shared login there is; nothing found is undefined", async () => {
    const f = fake({ list: { plaud: logins }, tokens: { "plaud/u-team": { accessToken: "T", expiresAt: null } } });
    const c = createTurnConnections({ connections: f.conns, turnToken: () => TT });
    expect(await c.plaudCreds("ana", { label: "team plaud", secretRef: "r" })).toMatchObject({ accessToken: "T" });
    expect(await c.plaudCreds("ana", { label: "shared" })).toMatchObject({ accessToken: "T" });
    expect(await c.plaudCreds("ana", { label: "Other", secretRef: "r" })).toBeUndefined();
  });
  it("'mine' never falls back to somebody else's login, and with no person (no 'mine' in the list) it is undefined", async () => {
    const onlyShared = fake({ list: { plaud: [logins[1]] }, tokens: { "plaud/u-team": { accessToken: "T", expiresAt: null } } });
    const c = createTurnConnections({ connections: onlyShared.conns, turnToken: () => TT });
    expect(await c.plaudCreds("ana", { label: "mine", user: "-" })).toBeUndefined();
    expect(onlyShared.asked.some((a) => a.startsWith("token"))).toBe(false); // no token was even asked for
  });
  it("Cloud's 404 (not there, or not this person's) and a login that has expired are 'not connected' (undefined); any other failure is raised", async () => {
    const f = fake({ list: { plaud: logins }, tokens: { "plaud/u-ana": undefined }, fail: { "plaud/u-team": new Error("login_expired: this login has expired and must be connected again") } });
    const c = createTurnConnections({ connections: f.conns, turnToken: () => TT });
    expect(await c.plaudCreds("ana", { label: "mine", user: "UANA" })).toBeUndefined();
    expect(await c.plaudCreds("ana", { label: "Team Plaud", secretRef: "r" })).toBeUndefined();
    const down = fake({ list: { plaud: logins }, fail: { "plaud/u-ana": new Error("Tonoman Cloud could not be reached just now") } });
    await expect(createTurnConnections({ connections: down.conns, turnToken: () => TT }).plaudCreds("ana", { label: "mine", user: "UANA" })).rejects.toThrow(/could not be reached/);
  });
  it("outside a tool call (no turn token) there is nothing to ask with: undefined, and Cloud is not asked", async () => {
    const f = fake({ list: { plaud: logins } });
    const c = createTurnConnections({ connections: f.conns, turnToken: () => undefined });
    expect(await c.plaudCreds("ana", { label: "mine", user: "UANA" })).toBeUndefined();
    expect(f.asked).toEqual([]);
    void withTurn;
  });
});

describe("which Plaud logins a person has", () => {
  it("what Cloud lists for this turn: their own as 'mine', the shared ones by label; a connection that is not connected is not a login; nobody ('-') has no 'mine'", async () => {
    const list = [...logins, { kind: "plaud", alias: "u-old", label: "Old", scope: "shared" as const, status: "revoked" }];
    const f = fake({ list: { plaud: list } });
    const c = createTurnConnections({ connections: f.conns, turnToken: () => TT });
    expect(await c.plaudLogins("UANA")).toEqual([{ label: "mine", user: "UANA", own: true }, { label: "Team Plaud" }]);
    expect(await c.plaudLogins("-")).toEqual([{ label: "Team Plaud" }]);
    expect(await createTurnConnections({ connections: f.conns, turnToken: () => undefined }).plaudLogins("UANA")).toEqual([]);
  });
});

describe("what is never kept or taken for another thing", () => {
  it("a captured bearer's stored JSON holds no key that looks like a refresh token, whatever its spelling", async () => {
    const stored = { authorization: "bearer X", refresh_token: "R1", refreshToken: "R2", "Refresh-Token": "R3", "x-device-id": "d1" };
    const f = fake({ list: { plaud: logins }, tokens: { "plaud/u-team": { accessToken: "X", expiresAt: null, token: stored } } });
    const c = createTurnConnections({ connections: f.conns, turnToken: () => TT });
    const creds = await c.plaudCreds("ana", { label: "Team Plaud", secretRef: "r" });
    expect(creds).toEqual({ tokenJson: JSON.stringify({ authorization: "bearer X", "x-device-id": "d1" }) });
    expect(JSON.stringify(creds)).not.toMatch(/R1|R2|R3/);
  });
  it("a shared login that someone labelled \"Mine\" is never the person's own: it is not offered, and `mine` does not reach it", async () => {
    const shared = [{ kind: "plaud", alias: "u-x", label: "Mine", scope: "shared" as const, status: "connected" }];
    const f = fake({ list: { plaud: shared }, tokens: { "plaud/u-x": { accessToken: "T", expiresAt: null } } });
    const c = createTurnConnections({ connections: f.conns, turnToken: () => TT });
    expect(await c.plaudLogins("UANA")).toEqual([]);
    expect(await c.plaudCreds("ana", { label: "mine", user: "UANA" })).toBeUndefined();
    expect(await c.plaudCreds("ana", { label: "Mine", secretRef: "r" })).toBeUndefined();
    expect(f.asked.some((a) => a.startsWith("token"))).toBe(false);
    for (const word of ["my own", "My Plaud", "own"]) {
      const g = fake({ list: { plaud: [{ ...shared[0], label: word }] } });
      expect(await createTurnConnections({ connections: g.conns, turnToken: () => TT }).plaudLogins("UANA"), word).toEqual([]);
    }
  });
});

describe("calendars", () => {
  const choices: CalendarChoice[] = [
    { label: "Work", kind: "google", alias: "g1" },
    { label: "Team", kind: "ics", alias: "i1", secretRef: "ics.url:x" },
  ];
  it("the feeds hold no address of a secret: google has none, ics has a name that only this module understands", async () => {
    const c = createTurnConnections({ connections: fake({}).conns, turnToken: () => TT });
    const feeds = await c.feeds(choices);
    expect(feeds).toEqual([{ kind: "google", alias: "g1", url: "" }, { kind: "ics", alias: "i1", url: "turn-ics:i1" }]);
    expect(JSON.stringify(feeds)).not.toContain("ics.url");
  });
  it("an ics feed is the text Cloud gives for its alias; a feed that is not there is an error with the alias only", async () => {
    const f = fake({ ics: { i1: "BEGIN:VCALENDAR\nEND:VCALENDAR" } });
    const c = createTurnConnections({ connections: f.conns, turnToken: () => TT });
    expect(await c.fetchIcs("turn-ics:i1")).toContain("BEGIN:VCALENDAR");
    await expect(c.fetchIcs("turn-ics:nope")).rejects.toThrow(/nope/);
    await expect(c.fetchIcs("https://example.test/feed.ics")).rejects.toThrow(/not a feed of this turn/);
  });
  it("google events are read with the access token Cloud gives, for the alias; no token, no read", async () => {
    const f = fake({ tokens: { "google/g1": { accessToken: "ya29.X", expiresAt: 9 } } });
    const read: { token: string; from: number; to: number }[] = [];
    const c = createTurnConnections({ connections: f.conns, turnToken: () => TT, googleEvents: async (token, feed, from, to) => (read.push({ token, from, to }), [{ summary: "Standup", start: from, end: to, attendees: [], source: { kind: feed.kind, alias: feed.alias } } as never]) });
    const events = await c.google({ kind: "google", alias: "g1", url: "" }, 100, 200);
    expect(events).toHaveLength(1);
    expect(read).toEqual([{ token: "ya29.X", from: 100, to: 200 }]);
    await expect(c.google({ kind: "google", alias: "none", url: "" }, 1, 2)).rejects.toThrow(/none/);
  });
});

describe("the calendars that are a person's own", () => {
  const cal = [
    { kind: "google", alias: "g-ana", label: "Ana's Google", scope: "mine" as const, status: "connected" },
    { kind: "google", alias: "g-team", label: "Team Google", scope: "shared" as const, status: "connected" },
    { kind: "google", alias: "g-old", label: "Old", scope: "mine" as const, status: "expired" },
  ];
  const ics = [{ kind: "ics", alias: "u-ana", label: "", scope: "mine" as const, status: "connected" }, { kind: "ics", alias: "x", label: "Odd", scope: "mine" as const, status: "connected" }];
  it("their own connected google and ics connections, by label (an empty label is the kind and alias); not the shared, not an expired one; asked of Cloud for this turn with the turn token", async () => {
    const f = fake({ list: { google: cal, ics: [ics[0]!, { ...ics[1]!, kind: "google" }] } });
    const c = createTurnConnections({ connections: f.conns, turnToken: () => TT });
    expect(await c.calendarOwn("UANA")).toEqual([
      { label: "Ana's Google", kind: "google", alias: "g-ana" },
      { label: "ics u-ana", kind: "ics", alias: "u-ana" },
    ]); // an answer of another kind in the list of a kind is dropped
    expect(f.asked).toEqual([`list google ${TT}`, `list ics ${TT}`]);
  });
  it("nobody (a run with no person, \"-\") and no turn token have none, and Cloud is not asked", async () => {
    const f = fake({ list: { google: cal } });
    expect(await createTurnConnections({ connections: f.conns, turnToken: () => TT }).calendarOwn("-")).toEqual([]);
    expect(await createTurnConnections({ connections: f.conns, turnToken: () => undefined }).calendarOwn("UANA")).toEqual([]);
    expect(f.asked).toEqual([]);
  });
});
