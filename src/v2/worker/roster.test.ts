// The roster has two shapes of agent row, by `source`, and both must be able to take turns.
//  - source "cloud": `config` IS the entry that Cloud's roster serves (what the Cloud link stored); the row id is the guid.
//    The v1 worker maps that entry to its AgentConfig (`agentConfigFromRegistry`); so does the v2 worker.
//  - source "file": the standalone config file. `config.config` is the AgentConfig. The row id is the agent's name.
// The fixture is a real Cloud row with every name, id and value made fake (the repository is public). Its shape is the real one.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fixture from "./fixtures/cloud-agent-row.json";
import type { Envelope } from "../../core/contracts";
import { wire } from "../../worker/worker";
import { configFromRoster } from "./runtime";
import { voiceNeedsVault } from "../../core/controlplane";
import { canTakeTurns } from "./rosterrow";
import { runTurnItem, type TurnRuntime } from "./turns";
import type { WorkItem } from "./client";

const cloudRow = { id: fixture.id, source: "cloud" as const, config: fixture.config as Record<string, unknown> };
const fileRow = { id: "chat", source: "file" as const, config: { instructions: "", config: { channel: "slack", displayName: "Chat" } } };
const jobRow = { id: "jobs", source: "file" as const, config: { instructions: "x" } };

// A Slack agent needs its two tokens to be wired. In the worker they come from the environment (or, later, from the refs).
const SAVED = { bot: process.env.SLACK_BOT_TOKEN, app: process.env.SLACK_APP_TOKEN };
beforeEach(() => {
  process.env.SLACK_BOT_TOKEN = "xoxb-test";
  process.env.SLACK_APP_TOKEN = "xapp-test";
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  for (const [k, v] of [["SLACK_BOT_TOKEN", SAVED.bot], ["SLACK_APP_TOKEN", SAVED.app]] as const) (v === undefined ? delete process.env[k] : (process.env[k] = v));
  vi.restoreAllMocks();
});

describe("an agent that Cloud serves can take turns", () => {
  it("is in the Config under its guid, which is the row id", () => {
    const cfg = configFromRoster([cloudRow]);
    expect(cfg.agents.map((a) => a.name)).toEqual([fixture.id]);
    expect(cfg.agents[0].guid).toBe(fixture.id);
  });

  it("is mapped as v1 maps it: the names the v1 worker reads (snake_case), the display name, the login mode and the Slack team", () => {
    const a = configFromRoster([cloudRow]).agents[0];
    expect(a).toMatchObject({
      displayName: "Test Agent",
      tenant: "test-tenant",
      harness: "claude-code",
      inference_mode: "per_user",
      inference_provider: "claude",
      auth_state: "ok",
      timezone: "America/New_York",
      max_turns: 40,
      channel: "slack",
      container: "",
    });
    expect(a.slack?.team_id).toBe("TTEST00001");
    expect(a.principals?.length).toBeGreaterThan(0);
    expect(a.skills?.length).toBeGreaterThan(0);
    expect(a.skills![0]).toMatchObject({ name: expect.any(String), instance: expect.any(String) });
    expect(Object.keys(a)).not.toContain("inferenceMode"); // the raw Cloud names are not what wire() reads
  });

  it("is wired by wire(), under its guid", () => {
    const wired = wire(configFromRoster([cloudRow]), new Set());
    expect([...wired.keys()]).toEqual([fixture.id]);
  });

  it("its identity text is written to a file, as v1 does, because the harness takes a file", () => {
    const written: Record<string, string> = {};
    const row = { ...cloudRow, config: { ...cloudRow.config, identity: "You are a test agent." } };
    const a = configFromRoster([row], { identityFile: (name, text) => ((written[name] = text), `/identity/${name}.md`) }).agents[0];
    expect(written).toEqual({ [fixture.id]: "You are a test agent." });
    expect(a.system_prompt_file).toBe(`/identity/${fixture.id}.md`);
    expect(configFromRoster([cloudRow]).agents[0].system_prompt_file).toBeUndefined(); // no identity text, no file
  });

  it("a turn for it is not failed with 'no agent in the roster' (the error of the stack run)", async () => {
    const wired = wire(configFromRoster([cloudRow]), new Set());
    const turns: string[] = [];
    // What the real runtime does: the gates run for an agent that is wired, and an agent that is not is null.
    const rt: TurnRuntime = {
      admit: async (agent: string, _env: Envelope) => (wired.has(agent) ? { admitted: true as const } : null),
      runTurn: async (input) => void turns.push(input.agent),
      postNotice: async () => {},
    };
    const item = { id: "w1", kind: "turn", attempt: 1, lease_until: "", payload: { agent: fixture.id, conversation: "hub:1", channel: "hub", user: "U1", text: "hi", sessionKey: "hub:1#U1", resume: false } } as WorkItem;
    const result = await runTurnItem(rt, item, { signal: new AbortController().signal, postEvents: async () => {} });
    expect(result.error ?? "").not.toContain("in the roster");
    expect(result.state).toBe("done");
    expect(turns).toEqual([fixture.id]);
  });
});

describe("an agent of the standalone file still works", () => {
  it("takes the AgentConfig from config.config, and the row id is its name", () => {
    const cfg = configFromRoster([fileRow]);
    expect(cfg.agents.map((a) => a.name)).toEqual(["chat"]);
    expect(cfg.agents[0]).toMatchObject({ channel: "slack", displayName: "Chat" });
    expect([...wire(cfg, new Set()).keys()]).toEqual(["chat"]);
  });

  it("a file agent with no config.config is job-only, and is not in the Config", () => {
    expect(configFromRoster([jobRow]).agents).toEqual([]);
  });

  it("a row with no source is a file row (the roster of an older runtime-api)", () => {
    const { source: _s, ...noSource } = fileRow;
    expect(configFromRoster([noSource]).agents.map((a) => a.name)).toEqual(["chat"]);
  });

  it("both kinds side by side, and a cloud entry is not mistaken for a file one", () => {
    const cfg = configFromRoster([cloudRow, fileRow, jobRow]);
    expect(cfg.agents.map((a) => a.name).sort()).toEqual(["chat", fixture.id].sort());
  });
});

describe("a cloud entry that cannot be wired here", () => {
  it("a channel the worker has no connector for is skipped, as v1 skips it, and the others stay", () => {
    const hubOnly = { ...cloudRow, id: "g2", config: { ...cloudRow.config, guid: "g2", channel: "webchat" } };
    expect(configFromRoster([hubOnly, fileRow]).agents.map((a) => a.name)).toEqual(["chat"]);
  });
});

describe("canTakeTurns is the filter of configFromRoster", () => {
  it("both decide the same way for each kind of row, so the refresh builds the runtime exactly when there is something to build", () => {
    const webchat = { ...cloudRow, id: "g2", config: { ...cloudRow.config, guid: "g2", channel: "webchat" } };
    const teams = { ...cloudRow, id: "g3", config: { ...cloudRow.config, guid: "g3", channel: "teams" } };
    for (const r of [cloudRow, webchat, teams, fileRow, jobRow, { id: "f2", config: fileRow.config }]) expect(canTakeTurns(r), r.id).toBe(configFromRoster([r]).agents.length > 0);
    expect([cloudRow, teams, fileRow].every(canTakeTurns)).toBe(true);
    expect([webchat, jobRow].some(canTakeTurns)).toBe(false);
  });
});

describe("rosterTag: a short fingerprint of the registry values of a roster", () => {
  const row = (id: string, resolved?: { botToken?: string; appToken?: string }) => ({ id, source: "cloud", config: {}, ...(resolved ? { resolved } : {}) });
  it("is empty when no row has values, the same for the same values in any order, and different when a value changes", async () => {
    const { rosterTag } = await import("./rosterrow");
    expect(rosterTag([row("a"), row("b")])).toBe("");
    const t1 = rosterTag([row("a", { botToken: "x1", appToken: "y1" }), row("b", { botToken: "x2" })]);
    expect(t1).toMatch(/^[0-9a-f]{16}$/);
    expect(rosterTag([row("b", { botToken: "x2" }), row("a", { botToken: "x1", appToken: "y1" })])).toBe(t1);
    expect(rosterTag([row("a", { botToken: "x1", appToken: "CHANGED" }), row("b", { botToken: "x2" })])).not.toBe(t1);
    expect(rosterTag([row("a", { botToken: "x1", appToken: "y1" })])).not.toBe(t1);
  });
  it("the tag does not contain a value", async () => {
    const { rosterTag } = await import("./rosterrow");
    expect(rosterTag([row("a", { botToken: "xoxb-SECRET-1", appToken: "xapp-SECRET-2" })])).not.toMatch(/SECRET|xox/);
  });
});

describe("the vault counts of an agent (the roster's `vaults`, Cloud #496)", () => {
  const withVaults = (v: unknown) => configFromRoster([{ ...cloudRow, config: { ...cloudRow.config, vaults: v } }]).agents[0];
  it("counts are carried as the agent's own `vaults`", () => {
    expect(withVaults({ read: 2, write: 1 }).vaults).toEqual({ read: 2, write: 1 });
    expect(withVaults({ read: 0, write: 0 }).vaults).toEqual({ read: 0, write: 0 });
  });
  it("absent (an older Cloud) is unknown, not zero", () => {
    expect(configFromRoster([cloudRow]).agents[0].vaults).toBeUndefined();
  });
  it.each([["a string", "many"], ["null", null], ["a negative count", { read: -1, write: 0 }], ["a fraction", { read: 0.5, write: 1 }], ["a text count", { read: "1", write: "1" }], ["one count missing", { read: 1 }], ["a huge count", { read: 1e12, write: 1 }]])(
    "%s is unknown too (never trusted into a number)",
    (_n, bad) => {
      expect(withVaults(bad).vaults).toBeUndefined();
    },
  );
});

describe("voiceNeedsVault: when the voice flow is left out up front", () => {
  it("v2, Cloud says the agent may write nowhere, a shared flow: yes", () => {
    expect(voiceNeedsVault(true, { write: 0 }, false)).toBe(true);
  });
  it("v1 never stops on the count (it files with git or its brain store)", () => {
    expect(voiceNeedsVault(false, { write: 0 }, false)).toBe(false);
  });
  it("a count above 0, or no count (an older Cloud), does not stop it", () => {
    expect(voiceNeedsVault(true, { write: 1 }, false)).toBe(false);
    expect(voiceNeedsVault(true, undefined, false)).toBe(false);
  });
  it("a per-person flow is not stopped by the AGENT's grants: each person's recap goes into their own vault", () => {
    expect(voiceNeedsVault(true, { write: 0 }, true)).toBe(false);
  });
});

describe("INFERENCE-ROUTE: the login gate is per agent", () => {
  const withRoute = (route: Record<string, unknown>, mode: "shared" | "per_user" = "per_user", authState = "unconfigured") => ({
    ...cloudRow,
    config: { ...cloudRow.config, inferenceMode: mode, authState, ...route },
  });
  const first = (rows: ReturnType<typeof withRoute>[], o: { servesLogins?: boolean } = {}) => (configFromRoster(rows as never, { ...o, log: () => {} }) as unknown as { agents: Record<string, unknown>[] }).agents[0]!;

  it("an agent on the seat, or with no route, keeps the registry's login mode and state (the gate stays)", () => {
    for (const route of [{}, { inferenceRoute: "seat" }, { inferenceRoute: "carrier-pigeon" }]) {
      expect(first([withRoute(route)])).toMatchObject({ inference_mode: "per_user", auth_state: "unconfigured" });
    }
  });
  it("an agent on Bedrock, an API key or an endpoint is asked for no login, whoever speaks", () => {
    for (const r of ["bedrock", "anthropic_key", "endpoint"]) {
      expect(first([withRoute({ inferenceRoute: r })]), r).toMatchObject({ inference_mode: "shared", auth_state: "ok", inference_route: r });
    }
  });
  it("the route, its settings, its key refs and the Hub address reach the agent's config; no value does", () => {
    const a = first([withRoute({ inferenceRoute: "bedrock", inferenceSettings: { region: "us-east-1" }, inferenceSecretRefs: { "aws-access-key-id": "inference-aws-access-key-id-A" }, hubUrl: "https://hub.example/t/agents/A" })]) as Record<string, unknown>;
    expect(a).toMatchObject({ inference_route: "bedrock", inference_settings: { region: "us-east-1" }, inference_secret_refs: { "aws-access-key-id": "inference-aws-access-key-id-A" }, hub_url: "https://hub.example/t/agents/A" });
  });
  it("the pool-wide switch still makes a seat agent ask nothing, as before", () => {
    expect(first([withRoute({})], { servesLogins: true })).toMatchObject({ inference_mode: "shared", auth_state: "ok" });
  });
});
