// The per-person Plaud poll on v2 (docs/v2/contract.md, "Per-person polls"): the tick of an agent whose Plaud scope is per person starts ONE poll run for each person who has connected Plaud in the Hub
// (the roster's `connections`), with that person's Hub account uuid as the run's user, and tells them through the chat id that the agent's `principals` hold for the same account.
import { describe, it, expect } from "vitest";
import { personRuns } from "./plaudpersons";
import { runSkillItem, type SkillRuntime } from "./skills";
import type { WorkItem } from "./client";
import { AlreadyStarted } from "./client";
import { vi, afterEach } from "vitest";
import { createTurnRuntime } from "./runtime";
import { lazyTurnRuntime } from "./lazyruntime";
import type { RosterRow } from "./rosterrow";
import type { ApiClient } from "./client";

afterEach(() => vi.restoreAllMocks());

const A1 = "123e4567-e89b-42d3-a456-426614174001";
const A2 = "123e4567-e89b-42d3-a456-426614174002";
const A3 = "123e4567-e89b-42d3-a456-426614174003";
const conn = (accountId: string | null, over: Record<string, unknown> = {}) => ({ kind: "plaud", alias: "u-" + accountId, scope: "per_person", accountId, status: "connected", connectedAt: "2026-12-01T00:00:00.000Z", ...over });
const cfg = {
  connections: [conn(A2), conn(A1), conn(A3), { ...conn(A3), alias: "dup" }, conn("x", { status: "revoked" }), conn("y", { scope: "shared" }), conn("z", { kind: "google" }), conn(null)],
  principals: [
    { kind: "slack_user_id", value: "U1", label: "Ana", accountId: A1 },
    { kind: "account", value: A1, label: "Ana", accountId: A1 },
    { kind: "slack_user_id", value: "U2", label: "Ben", accountId: A2 },
  ],
};
const input = { agent: "g-bot", notify: "UOWNER" };

describe("personRuns", () => {
  it("one run for each person with a connected per-person Plaud login, in a fixed order, once each; the run is a plaud-poll for that person (the user is their account uuid)", () => {
    const { runs } = personRuns(cfg, input);
    expect(runs.map((r) => r.run.user)).toEqual([A1, A2]); // A3 has no chat id: skipped below
    expect(runs[0]).toEqual({
      workflowId: `plaud-poll:g-bot:${A1}`,
      run: { agent: "g-bot", skill: "plaud-poll", body: "plaud-poll", user: A1, input: { agent: "g-bot", person: A1, notify: "U1" } },
    });
    expect((runs[1].run.input as { notify: string }).notify).toBe("U2");
  });
  it("a person with no chat id on this agent is not polled and is said: the account, and why (no guess, no notify of somebody else)", () => {
    const { skipped, runs } = personRuns(cfg, input);
    expect(skipped).toEqual([{ accountId: A3, why: "has no chat id on this agent" }]);
    expect(runs.some((r) => r.run.user === A3)).toBe(false);
  });
  it("a revoked or pending login, a shared one, another kind and a connection with no account are never polled", () => {
    const { runs, skipped } = personRuns({ connections: [conn("x", { status: "revoked" }), conn("y", { scope: "shared" }), conn("z", { kind: "google" }), conn(null), conn("w", { status: "pending" })], principals: [] }, input);
    expect(runs).toEqual([]);
    expect(skipped).toEqual([]);
  });
  it("the copy of the skill (a numbered tool copy) is passed on", () => {
    const { runs } = personRuns(cfg, { ...input, copy: "meeting-recap-2" });
    expect((runs[0].run.input as { copy?: string }).copy).toBe("meeting-recap-2");
  });
  it("no connections at all: nothing", () => {
    expect(personRuns({}, input)).toEqual({ runs: [], skipped: [] });
  });
});

const item = (input: Record<string, unknown>) => ({ id: "s1", kind: "skill_run", attempt: 1, lease_until: "", payload: { body: "plaud-poll", input, agent: "g-bot" } }) as unknown as WorkItem;
const ctx = () => ({ signal: new AbortController().signal, postEvents: async () => {} });

describe("the poll tick of a per-person agent", () => {
  it("starts one run for each person (the run of a person who is still polling is not started twice) and says who was left out; the tick's own body does not run", async () => {
    const started: { id: string; run: Record<string, unknown> }[] = [];
    let bodyRan = false;
    const rt = {
      skillActs: async () => ((bodyRan = true), {}),
      startSkillRun: async (id: string, run: Record<string, unknown>) => {
        if (id.endsWith(A2)) throw new AlreadyStarted();
        started.push({ id, run });
      },
      personPolls: async (agent: string, i: Record<string, unknown>) => (agent === "g-bot" ? personRuns(cfg, i as { agent: string }) : undefined),
    } as unknown as SkillRuntime;
    const r = await runSkillItem(rt, item(input), ctx());
    expect(bodyRan).toBe(false);
    expect(started.map((s) => s.run.user)).toEqual([A1]);
    expect(r).toMatchObject({ state: "done", result: { started: [A1], alreadyRunning: [A2], skipped: [{ accountId: A3, why: "has no chat id on this agent" }] } });
  });
  it("an agent that is not per person, and the poll of one person (it has `person`), run the body as before", async () => {
    let bodyRan = 0;
    const rt = {
      skillActs: async () => ((bodyRan++, {})),
      startSkillRun: async () => {
        throw new Error("must not start");
      },
      personPolls: async () => undefined,
    } as unknown as SkillRuntime;
    await runSkillItem(rt, item(input), ctx());
    const rt2 = { ...rt, personPolls: async () => personRuns(cfg, input) } as unknown as SkillRuntime;
    await runSkillItem(rt2, item({ ...input, person: A1 }), ctx());
    expect(bodyRan).toBe(2);
  });
});

describe("the real turn runtime and the poll of a per-person agent", () => {
  const row = (id: string, scope: string): RosterRow =>
    ({
      id,
      source: "cloud",
      config: { guid: id, name: id, channel: "slack", botTokenRef: "registry:bot", appTokenRef: "registry:app", flows: { voice: { plaud_scope: scope } }, connections: cfg.connections, principals: cfg.principals },
      resolved: { botToken: "xoxb-t", appToken: "xapp-t" },
    }) as unknown as RosterRow;
  it("the roster's connections and principals reach personPolls; an agent whose Plaud is shared, and an agent that is not served, have none", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const stop = new AbortController();
    const client = { roster: async () => ({ version: 1, agents: [row("g-per", "per_person"), row("g-shared", "shared")] }) } as unknown as ApiClient;
    const rt = await createTurnRuntime(client, stop.signal);
    try {
      const plan = await rt.personPolls!("g-per", { agent: "g-per" });
      expect(plan?.runs.map((r) => r.run.user)).toEqual([A1, A2]);
      expect(plan?.skipped).toEqual([{ accountId: A3, why: "has no chat id on this agent" }]);
      expect(await rt.personPolls!("g-shared", { agent: "g-shared" })).toBeUndefined();
      expect(await rt.personPolls!("g-nobody", { agent: "g-nobody" })).toBeUndefined();
    } finally {
      stop.abort();
    }
  });
});

describe("the lazy runtime that the worker really uses forwards the Plaud methods (found when the key list test failed: the per-person fan-out would never have run)", () => {
  it("personPolls and plaudLogin reach the real runtime, with their arguments, and answer what it answers", async () => {
    const calls: unknown[][] = [];
    const real = {
      personPolls: async (...a: unknown[]) => (calls.push(["polls", ...a]), { runs: [], skipped: [] }),
      plaudLogin: async (...a: unknown[]) => (calls.push(["login", ...a]), "not_connected" as const),
    } as never;
    const lazy = lazyTurnRuntime(async () => real, async () => {});
    expect(await lazy.personPolls!("g", { agent: "g" })).toEqual({ runs: [], skipped: [] });
    expect(await lazy.plaudLogin!("g", "acct")).toBe("not_connected");
    expect(calls).toEqual([["polls", "g", { agent: "g" }], ["login", "g", "acct"]]);
  });
});
