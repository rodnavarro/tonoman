// The per-person poll must not loop, and the schedule must reach it (found on a stack: 1,576 `plaud-poll` items in under a minute; the roster's schedule row is `skills-tick`).
// The items here are made the way runtime-api makes them (`skillRunPayload`, the same function `startSkillRun` uses), not by hand: a hand-made payload is how the first test passed while the real item did not.
import { describe, it, expect } from "vitest";
import { personRuns } from "./plaudpersons";
import { runSkillItem, type SkillRuntime } from "./skills";
import { SkillRunRefusedError, type WorkItem } from "./client";
import { skillRunPayload } from "../queue/skillruns";

const A1 = "123e4567-e89b-42d3-a456-426614174001";
const A2 = "123e4567-e89b-42d3-a456-426614174002";
const cfg = {
  connections: [A1, A2].map((a) => ({ kind: "plaud", alias: "u-" + a, scope: "per_person", accountId: a, status: "connected" })),
  principals: [
    { kind: "slack_user_id", value: "U1", label: "Ana", accountId: A1 },
    { kind: "slack_user_id", value: "U2", label: "Ben", accountId: A2 },
  ],
};
const ctx = () => ({ signal: new AbortController().signal, postEvents: async () => {} });
const asItem = (payload: Record<string, unknown>) => ({ id: "w", kind: "skill_run", attempt: 1, lease_until: "", payload }) as unknown as WorkItem;

/** A runtime whose started runs are kept; `bodyInputs` is what the poll body was asked to do (its `findNewRecordings` input and its `sayVerbatim` target). */
function runtime(opts: { due?: { recaps: string[]; agendas: string[]; notify: string; agendaVersion?: number }; perPerson?: boolean; refuse?: (id: string) => Error | undefined; people?: typeof cfg } = {}) {
  const started: { id: string; run: Record<string, unknown>; parent?: string }[] = [];
  const bodyCalls: string[] = [];
  const rt = {
    skillActs: async () => ({
      voicePlan: async () => ({ skill: "meeting-recap", version: 1 }),
      findNewRecordings: async (i: { agent: string; copy?: string }) => (bodyCalls.push("find:" + i.agent + ":" + (i.copy ?? "")), []),
      sayVerbatim: async () => {},
      skillRunStatus: async () => undefined,
      skillsDue: async () => opts.due ?? { recaps: [], agendas: [], notify: "UOWNER" },
    }),
    startSkillRun: async (id: string, run: Record<string, unknown>, parent?: string) => {
      const no = opts.refuse?.(id);
      if (no) throw no;
      started.push({ id, run, parent });
    },
    personPolls: async (agent: string, i: Record<string, unknown>) => (opts.perPerson === false ? undefined : agent === "g-bot" ? personRuns(opts.people ?? cfg, { ...i, agent } as { agent: string }) : undefined),
    plaudLogin: async () => undefined,
  } as unknown as SkillRuntime;
  return { rt, started, bodyCalls };
}

describe("a started person run does not fan out again", () => {
  it("the item that runtime-api makes from a person run carries the person where the guard looks (no run is started, the poll body runs)", async () => {
    const { runs } = personRuns(cfg, { agent: "g-bot", notify: "UOWNER" });
    const payload = skillRunPayload({ poolId: "p", workflowId: runs[0].workflowId, run: runs[0].run as never }, "run-1");
    const { rt, started, bodyCalls } = runtime();
    const r = await runSkillItem(rt, asItem(payload), ctx());
    expect(started).toEqual([]);
    expect(r).toMatchObject({ state: "done" });
    expect(bodyCalls).toEqual(["find:g-bot:"]);
  });
  it("the poll body gets the person and the chat id of that person (not undefined)", async () => {
    const { runs } = personRuns(cfg, { agent: "g-bot", notify: "UOWNER" });
    const payload = skillRunPayload({ poolId: "p", workflowId: runs[0].workflowId, run: runs[0].run as never }, "run-1") as { input: Record<string, unknown>; user?: string };
    expect(payload.input.person).toBe(A1);
    expect(payload.input.notify).toBe("U1");
    expect(payload.input.agent).toBe("g-bot");
    expect(payload.user).toBe(A1);
  });
  it("SAFETY: even a person run whose input lost its `person` never fans out (the workflow id says it is one person's poll)", async () => {
    const { rt, started } = runtime();
    await runSkillItem(rt, asItem({ body: "plaud-poll", workflowId: `plaud-poll:g-bot:${A1}`, agent: "g-bot", input: { agent: "g-bot" } }), ctx());
    expect(started).toEqual([]);
  });
  it("the scheduled poll (no person, an id that is not a person's) still fans out, once for each person", async () => {
    const { rt, started } = runtime();
    await runSkillItem(rt, asItem({ body: "plaud-poll", agent: "g-bot", input: { agent: "g-bot" } }), ctx());
    expect(started.map((s) => s.run.user)).toEqual([A1, A2]);
  });
  it("the chain ends: every run that a fan-out starts, taken through runtime-api's payload and run again, starts nothing", async () => {
    const { rt, started } = runtime();
    await runSkillItem(rt, asItem({ body: "plaud-poll", agent: "g-bot", input: { agent: "g-bot" } }), ctx());
    const first = [...started];
    started.length = 0;
    for (const s of first) await runSkillItem(rt, asItem(skillRunPayload({ poolId: "p", workflowId: s.id, run: s.run as never }, "r")), ctx());
    expect(started).toEqual([]);
  });
});

describe("what the fan-out sends to runtime-api (its hard guards need these)", () => {
  it("each person run names its parent (the item that started it) and carries an idempotency key of agent, person, copy and tick", async () => {
    const { rt, started } = runtime();
    await runSkillItem(rt, { ...asItem({ body: "plaud-poll", agent: "g-bot", scheduledAt: "2026-12-01T10:00:30.000Z", input: { agent: "g-bot" } }), id: "tick-item" } as WorkItem, ctx());
    expect(started.map((s) => s.parent)).toEqual(["tick-item", "tick-item"]);
    expect(started.map((s) => s.run.idempotencyKey)).toEqual([`g-bot:plaud-poll:${A1}::2026-12-01T10:00`, `g-bot:plaud-poll:${A2}::2026-12-01T10:00`]);
  });
  it("the agenda run that a tick starts names its parent too", async () => {
    const { rt, started } = runtime({ due: { recaps: [], agendas: ["agenda-brief"], notify: "UOWNER", agendaVersion: 1 } });
    await runSkillItem(rt, { ...asItem({ body: "skills-tick", agent: "g-bot", input: { agent: "g-bot" } }), id: "tick-item" } as WorkItem, ctx());
    expect(started.every((s) => s.parent === "tick-item")).toBe(true);
    expect(started.length).toBeGreaterThan(0);
  });
});

describe("the skills-tick of a per-person agent (the roster's schedule row)", () => {
  const due = { recaps: ["meeting-recap"], agendas: [], notify: "UOWNER" };
  it("starts the poll of each person and does not poll inline with no person (the inline poll found no account)", async () => {
    const { rt, started, bodyCalls } = runtime({ due });
    const r = await runSkillItem(rt, asItem({ body: "skills-tick", agent: "g-bot", input: { agent: "g-bot" } }), ctx());
    expect(r).toMatchObject({ state: "done" });
    expect(started.map((s) => s.run.user)).toEqual([A1, A2]);
    expect(bodyCalls).toEqual([]);
  });
  it("a tick with no recap copy due starts nothing", async () => {
    const { rt, started } = runtime({ due: { recaps: [], agendas: [], notify: "UOWNER" } });
    await runSkillItem(rt, asItem({ body: "skills-tick", agent: "g-bot", input: { agent: "g-bot" } }), ctx());
    expect(started).toEqual([]);
  });
  it("the agenda copies of the same tick still start (the tick is not given up for the fan-out)", async () => {
    const { rt, started } = runtime({ due: { recaps: ["meeting-recap"], agendas: ["agenda-brief"], notify: "UOWNER", agendaVersion: 1 } });
    await runSkillItem(rt, asItem({ body: "skills-tick", agent: "g-bot", input: { agent: "g-bot" } }), ctx());
    expect(started.some((s) => (s.run as { skill?: string }).skill === "agenda-brief")).toBe(true);
    expect(started.filter((s) => (s.run as { skill?: string }).skill === "plaud-poll")).toHaveLength(2);
  });
  it("two recap copies due: each copy gets its own person runs (the id has the copy, so the second is not taken for the first)", async () => {
    const { rt, started } = runtime({ due: { recaps: ["meeting-recap", "meeting-recap-2"], agendas: [], notify: "UOWNER" } });
    await runSkillItem(rt, asItem({ body: "skills-tick", agent: "g-bot", input: { agent: "g-bot" } }), ctx());
    expect(new Set(started.map((s) => s.id)).size).toBe(4);
  });
  it("an agent that is not per person ticks inline, as before", async () => {
    const { rt, started, bodyCalls } = runtime({ due, perPerson: false });
    await runSkillItem(rt, asItem({ body: "skills-tick", agent: "g-bot", input: { agent: "g-bot" } }), ctx());
    expect(started).toEqual([]);
    expect(bodyCalls).toEqual(["find:g-bot:"]);
  });
});

describe("a refused start does not stop the others (a 429 on one person; more than 50 people)", () => {
  const five = ["1", "2", "3", "4", "5"].map((n) => `123e4567-e89b-42d3-a456-42661417400${n}`);
  const people = {
    connections: five.map((a) => ({ kind: "plaud", alias: "u-" + a, scope: "per_person", accountId: a, status: "connected" })),
    principals: five.map((a, i) => ({ kind: "slack_user_id", value: "U" + (i + 1), label: "P" + i, accountId: a })),
  };
  const refuseThird = (id: string) => (id.endsWith(five[2]) ? new SkillRunRefusedError(429, "too_many", "cap") : undefined);
  it("the poll item: the third of five is refused; the other four are started, and the result says who was refused and why", async () => {
    const { rt, started } = runtime({ people, refuse: refuseThird });
    const r = await runSkillItem(rt, asItem({ body: "plaud-poll", agent: "g-bot", scheduledAt: "2026-12-01T10:00:00.000Z", input: { agent: "g-bot" } }), ctx());
    expect(started.map((s) => s.run.user)).toEqual([five[0], five[1], five[3], five[4]]);
    expect(r).toMatchObject({ state: "done", result: { started: [five[0], five[1], five[3], five[4]], refused: [{ person: five[2], why: "too_many" }] } });
  });
  it("the tick: the later persons are started AND the agenda copy still runs", async () => {
    const { rt, started } = runtime({ people, refuse: refuseThird, due: { recaps: ["meeting-recap"], agendas: ["agenda-brief"], notify: "UOWNER", agendaVersion: 1 } });
    const r = await runSkillItem(rt, asItem({ body: "skills-tick", agent: "g-bot", input: { agent: "g-bot" } }), ctx());
    expect(r).toMatchObject({ state: "done" });
    expect(started.filter((s) => (s.run as { skill?: string }).skill === "plaud-poll")).toHaveLength(4);
    expect(started.some((s) => (s.run as { skill?: string }).skill === "agenda-brief")).toBe(true);
  });
  it("an error that is not a refusal (a 500, a network error) is also per person: said as start_failed, with no message in the result", async () => {
    const { rt, started } = runtime({ people, refuse: (id) => (id.endsWith(five[0]) ? new Error("connect ECONNREFUSED 10.0.0.1 token=abc") : undefined) });
    const r = await runSkillItem(rt, asItem({ body: "plaud-poll", agent: "g-bot", input: { agent: "g-bot" } }), ctx());
    expect(started).toHaveLength(4);
    expect(JSON.stringify(r)).toMatch(/start_failed/);
    expect(JSON.stringify(r)).not.toMatch(/ECONNREFUSED|10\.0\.0\.1|token=abc/);
  });
});

describe("the key of a tick", () => {
  it("a tick with no scheduledAt falls back to the minute it runs in (documented in the contract); with it, the key holds the scheduled minute", async () => {
    const { rt, started } = runtime();
    await runSkillItem(rt, asItem({ body: "plaud-poll", agent: "g-bot", input: { agent: "g-bot" } }), ctx());
    expect(String(started[0].run.idempotencyKey)).toMatch(new RegExp(`^g-bot:plaud-poll:${A1}::\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d$`));
  });
});
