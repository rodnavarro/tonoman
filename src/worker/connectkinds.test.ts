import { describe, expect, it } from "vitest";
import { connectKindsOf } from "./connectkinds";
import { run, CONNECT_KINDS } from "./commands";
import { dropWatch } from "./skills/drop-watch";

// The connectors an agent offers are the ones it may use, never one fixed list for every agent: a
// fixed list showed people the names of connectors (and of other customers' systems) that the agent
// they were talking to has nothing to do with.

/** The connector the drop-watch skill needs, read from its own manifest. */
const dropKind = dropWatch.requires[0]!.kind;
const skill = (name: string) => ({ name }) as never;

describe("connectKindsOf: what an agent may connect", () => {
  /** The voice flow switched off, so a case shows only what it is about. */
  const noVoice = { voice: { enabled: "false" } };

  it("an agent on the seat route with no skills and its voice flow off: only its own sign-in", () => {
    expect(connectKindsOf({ inference_route: "seat", flows: noVoice })).toEqual(["claude"]);
    expect(connectKindsOf({ flows: noVoice })).toEqual(["claude"]); // no route given: the seat, as before
    expect(connectKindsOf({ inference_route: "seat", inference_provider: "codex", flows: noVoice })).toEqual(["codex"]);
  });

  it("an agent on Bedrock (or a key, or an endpoint) has no sign-in to offer, and with nothing else, nothing", () => {
    for (const r of ["bedrock", "anthropic_key", "endpoint"] as const) expect(connectKindsOf({ inference_route: r, flows: noVoice })).toEqual([]);
  });

  it("the voice flow runs with no rows at all (as the worker runs it): the recorder and the calendars; switched off: none", () => {
    expect(connectKindsOf({ inference_route: "bedrock" })).toEqual(["plaud", "google", "outlook", "ics"]);
    expect(connectKindsOf({ inference_route: "bedrock", flows: {} })).toEqual(["plaud", "google", "outlook", "ics"]);
    expect(connectKindsOf({ inference_route: "bedrock", flows: { voice: { notify_channel: "C1" } } })).toEqual(["plaud", "google", "outlook", "ics"]);
    expect(connectKindsOf({ inference_route: "bedrock", flows: { voice: { enabled: "false" } } })).toEqual([]);
    expect(connectKindsOf({ inference_route: "bedrock", flows: { voice: { enabled: "FALSE" } } })).toEqual([]);
  });

  it("a Cloud agent as the roster gives it (seat, shared, no skills, no voice rows): its sign-in and what its running voice flow needs; with the flow off, only its sign-in", () => {
    const row = { inference_route: "seat", inference_mode: "shared", auth_state: "ok", skills: [], flows: {}, granted_tools: [] };
    expect(connectKindsOf(row as never)).toEqual(["claude", "plaud", "google", "outlook", "ics"]);
    expect(connectKindsOf({ ...row, flows: noVoice } as never)).toEqual(["claude"]);
  });

  it("a calendar skill brings the calendar connectors, and only those", () => {
    expect(connectKindsOf({ inference_route: "bedrock", flows: noVoice, skills: [skill("agenda-brief")] })).toEqual(["google", "outlook", "ics"]);
  });

  it("the recap skill brings the recorder and the calendars", () => {
    expect(connectKindsOf({ inference_route: "bedrock", flows: noVoice, skills: [skill("meeting-recap")] })).toEqual(["plaud", "google", "outlook", "ics"]);
  });

  it("the drop-watch skill brings the connector its manifest requires", () => {
    expect(connectKindsOf({ inference_route: "bedrock", flows: noVoice, skills: [skill("drop-watch")] })).toEqual([dropKind]);
    expect(CONNECT_KINDS as readonly string[]).toContain(dropKind);
  });

  it("an unknown skill, or one that needs no connector, adds nothing", () => {
    expect(connectKindsOf({ inference_route: "bedrock", flows: noVoice, skills: [skill("receipts"), skill("not-a-skill")] })).toEqual([]);
  });

  it("keeps the order of CONNECT_KINDS, with no duplicates", () => {
    const out = connectKindsOf({ inference_route: "seat", skills: [skill("drop-watch"), skill("meeting-recap"), skill("agenda-brief")], flows: { voice: {} } });
    expect(out).toEqual(CONNECT_KINDS.filter((k) => out.includes(k)));
    expect(new Set(out).size).toBe(out.length);
  });
});

describe("the commands use the agent's own list", () => {
  const base = {
    getMode: () => "compact",
    setMode: () => {},
    lastUsage: () => undefined,
    windows: async () => [],
    getModel: () => undefined,
    setModel: () => {},
    connectClaude: async () => "claude login",
    connectPlaud: async () => "plaud login",
    disconnectPlaud: async () => "plaud forgotten",
    beginOauth: async () => ({ url: "https://example.test/auth" }),
    plaudConnected: async () => false,
    connections: async () => [],
  };
  const others = CONNECT_KINDS.filter((k) => k !== "claude");
  /** An agent that may only sign in: the shape of one whose turns get only their MCP servers. */
  const signInOnly = { ...base, connectKinds: () => ["claude"] } as never;
  const nothing = { ...base, connectKinds: () => [] } as never;

  it("`!connect` with no name offers only the agent's own connectors", async () => {
    const out = (await run(signInOnly, "a", "c", { name: "connect", arg: "" }))!;
    expect(out).toContain("`!connect claude`");
    for (const k of others) expect(out).not.toContain(k);
    expect(await run(nothing, "a", "c", { name: "connect", arg: "" })).toMatch(/nothing to connect/i);
  });

  it("`!connect <a connector it does not use>` is refused in words, without listing the rest", async () => {
    for (const k of others) {
      const out = (await run(signInOnly, "a", "c", { name: "connect", arg: k }))!;
      expect(out).toBe(`This agent does not use ${k}.`);
    }
    const out = (await run(signInOnly, "a", "c", { name: "connect", arg: "dropbox" }))!;
    expect(out).toBe("This agent does not use dropbox.");
  });

  it("a connector it does use still works", async () => {
    expect(await run(signInOnly, "a", "c", { name: "connect", arg: "claude" })).toBe("claude login");
    expect(await run({ ...base, connectKinds: () => ["plaud"] } as never, "a", "c", { name: "connect", arg: "plaud" })).toBe("plaud login");
  });

  it("on a v2 worker, a connector it does not use is refused rather than sent to the Hub", async () => {
    const v2 = { ...base, connectInHub: "HUB", connectKinds: () => ["claude"] } as never;
    expect(await run(v2, "a", "c", { name: "connect", arg: "plaud" })).toBe("This agent does not use plaud.");
    expect(await run({ ...base, connectInHub: "HUB", connectKinds: () => ["plaud"] } as never, "a", "c", { name: "connect", arg: "plaud" })).toBe("HUB");
  });

  it("`!disconnect` follows the same list", async () => {
    expect(await run(signInOnly, "a", "c", { name: "disconnect", arg: "plaud" })).toBe("This agent does not use plaud.");
    const out = (await run(signInOnly, "a", "c", { name: "disconnect", arg: "" }))!;
    expect(out).toContain("`!disconnect claude`");
    expect(out).not.toContain("plaud");
  });

  it("`!help`, and the help after an unknown command, name only the agent's own connectors", async () => {
    for (const cmd of [{ name: "help", arg: "" }, { name: "frobnicate", arg: "" }]) {
      const out = (await run(signInOnly, "a", "c", cmd))!;
      expect(out).toContain("`!connect claude`");
      for (const k of others) expect(out).not.toContain(`!connect ${k}`);
      expect(out).not.toContain(dropKind.toUpperCase());
      expect(out).not.toMatch(/!disconnect plaud/);
    }
    const bare = (await run(nothing, "a", "c", { name: "help", arg: "" }))!;
    expect(bare).not.toMatch(/!connect\s/); // `!connections` (the list of logins) stays
    expect(bare).toContain("!status");
  });

  it("`!connections` with nothing connected suggests only the agent's own", async () => {
    const out = (await run(signInOnly, "a", "c", { name: "connections", arg: "" }))!;
    expect(out).toContain("`!connect claude`");
    for (const k of others) expect(out).not.toContain(k);
    expect(await run(nothing, "a", "c", { name: "connections", arg: "" })).toBe("Nothing is connected yet.");
  });

  it("with no list given (a deployment that does not say), the old full list stays", async () => {
    const out = (await run(base as never, "a", "c", { name: "connect", arg: "" }))!;
    for (const k of CONNECT_KINDS) expect(out).toContain(k);
  });
});
