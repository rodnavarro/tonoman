import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { makeTestDb, type TestDb } from "../db/testdb";
import { createApi, hashToken } from "../api/server";
import { upsertSchedule, tickSchedules } from "../queue/schedules";
import { startSkillRun } from "../queue/skillruns";
import { ApiClient, AlreadyStarted } from "./client";
import { runWorkerLoop } from "./loop";
import { makeHandler } from "./main";
import { parseDuration, makeSkillEnv, SkillFailure, type SkillRuntime } from "./skills";
import type { TurnRuntime } from "./turns";

vi.setConfig({ testTimeout: 20_000 }); // these tests wait for real polls, and the suite runs many files at once

let t: TestDb;
let srv: Server;
let base: string;
const WORKER = "worker-token";
const H = { authorization: `Bearer ${WORKER}`, "content-type": "application/json" };

beforeAll(async () => {
  t = await makeTestDb("skills");
  srv = createApi({ db: t.pool });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
});
afterAll(async () => {
  srv.closeAllConnections();
  srv.close();
  await t.drop();
});
beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  for (const tb of ["skill_run", "schedule", "run_event", "message", "turn", "work", "conversation", "worker", "agent", "pool"]) await t.pool.query(`DELETE FROM ${tb}`);
  await t.pool.query("INSERT INTO pool (id, name, token_hash) VALUES ('p1','one',$1)", [hashToken(WORKER)]);
  await t.pool.query(`INSERT INTO agent (id, pool_id, config) VALUES ('bot','p1','{"instructions":"x"}')`);
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(f: () => Promise<boolean>, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await f()) return;
    await sleep(50);
  }
  throw new Error("timed out waiting");
}
const post = (path: string, body: unknown, headers = H) => fetch(base + path, { method: "POST", headers, body: JSON.stringify(body) });
const works = async () => (await t.pool.query("SELECT * FROM work WHERE kind='skill_run' ORDER BY created_at")).rows;

describe("parseDuration", () => {
  it("reads the durations the bodies use", () => {
    expect(parseDuration("30 seconds")).toBe(30_000);
    expect(parseDuration("5 minutes")).toBe(300_000);
    expect(parseDuration("2h")).toBe(7_200_000);
    expect(parseDuration("250 ms")).toBe(250);
    expect(parseDuration(1500)).toBe(1500);
    expect(() => parseDuration("soon")).toThrow();
  });
});

describe("POST /v1/skill-runs", () => {
  const run = { agent: "bot", skill: "drop-watch", itemKey: "k1", version: 1 };

  it("starts a run as a work item with a skill_run record", async () => {
    const r = await post("/v1/skill-runs", { workflowId: "skill:bot:U1:k1", run });
    expect(r.status).toBe(202);
    const w = (await works())[0];
    expect(w).toMatchObject({ state: "queued", pool_id: "p1", payload: { body: "run-skill", workflowId: "skill:bot:U1:k1", agent: "bot", skill: "drop-watch", input: run } });
    expect((await t.pool.query("SELECT agent_id, skill, state FROM skill_run WHERE id=$1", [w.ref_id])).rows[0]).toEqual({ agent_id: "bot", skill: "drop-watch", state: "queued" });
  });

  it("a run whose id is still open is already started (409), also under 5 requests at once", async () => {
    const rs = await Promise.all(Array.from({ length: 5 }, () => post("/v1/skill-runs", { workflowId: "same", run })));
    expect(rs.map((r) => r.status).sort()).toEqual([202, 409, 409, 409, 409]);
    expect(await works()).toHaveLength(1);
    expect((await t.pool.query("SELECT count(*)::int n FROM skill_run")).rows[0].n).toBe(1);
  });

  it("once the run has ended, the same id may start again", async () => {
    await post("/v1/skill-runs", { workflowId: "again", run });
    await t.pool.query("UPDATE work SET state = 'done' WHERE kind='skill_run'");
    expect((await post("/v1/skill-runs", { workflowId: "again", run })).status).toBe(202);
  });

  it("refuses an unknown agent, a bad body and a call without the worker token", async () => {
    expect((await post("/v1/skill-runs", { workflowId: "x", run: { ...run, agent: "nope" } })).status).toBe(404);
    expect((await post("/v1/skill-runs", { run })).status).toBe(400);
    expect((await post("/v1/skill-runs", { workflowId: "x", run }, { "content-type": "application/json" })).status).toBe(401);
  });

  it("the queue function says false for an open run", async () => {
    expect(await startSkillRun(t.pool, { poolId: "p1", workflowId: "q", run })).toBe(true);
    expect(await startSkillRun(t.pool, { poolId: "p1", workflowId: "q", run })).toBe(false);
  });
});

describe("the schedule tick carries what the body needs", () => {
  it("the item has the body (the schedule's skill) and the schedule's input", async () => {
    await upsertSchedule(t.pool, { id: "s1", agentId: "bot", poolId: "p1", skill: "agenda-tick", cron: "*/5 * * * *", input: { agent: "bot", notify: "U1", version: 5 } });
    await t.pool.query("UPDATE schedule SET next_run_at = now() - interval '1 second'");
    await tickSchedules(t.pool);
    expect((await works())[0].payload).toMatchObject({ body: "agenda-tick", input: { agent: "bot", notify: "U1", version: 5 } });
  });

  it("a schedule with no input gets the agent", async () => {
    await upsertSchedule(t.pool, { id: "s2", agentId: "bot", poolId: "p1", skill: "skills-tick", cron: "*/5 * * * *" });
    await t.pool.query("UPDATE schedule SET next_run_at = now() - interval '1 second'");
    await tickSchedules(t.pool);
    expect((await works())[0].payload).toMatchObject({ body: "skills-tick", input: { agent: "bot" } });
  });
});

describe("the v2 environment of a Skill body", () => {
  const rt: SkillRuntime = { skillActs: async () => ({}) as never, startSkillRun: async () => {} };
  const env = makeSkillEnv(rt, {} as never, new AbortController().signal, 123);
  it("has no history to replay, a fixed start time, and failures it can tell", () => {
    expect(env.patched("x")).toBe(true);
    expect(env.startedAt()).toBe(123);
    const f = env.nonRetryable("m", "T");
    expect(f).toBeInstanceOf(SkillFailure);
    expect(env.isFailure(f)).toBe(true);
    expect(env.isFailure(new Error("plain"))).toBe(false);
    expect(env.isAlreadyStarted(new AlreadyStarted())).toBe(true);
    expect(env.isAlreadyStarted(new Error("x"))).toBe(false);
  });
  it("a sleep ends early when the worker stops", async () => {
    const ac = new AbortController();
    const e = makeSkillEnv(rt, {} as never, ac.signal);
    const t0 = Date.now();
    const p = e.sleep("30 seconds");
    setTimeout(() => ac.abort(), 50);
    await p;
    expect(Date.now() - t0).toBeLessThan(2000);
  });
});

describe("skill_run items on the worker", () => {
  function startWorker(acts: Record<string, (...a: any[]) => unknown>) {
    const calls: unknown[][] = [];
    const act = new Proxy({}, { get: (_t, name: string) => (name === "then" ? undefined : async (...args: unknown[]) => (calls.push([name, ...args]), acts[name]?.(...args))) });
    const client = new ApiClient(base, WORKER);
    const rt = {
      admit: async () => null,
      runTurn: async () => {},
      postNotice: async () => {},
      skillActs: async () => act as never,
      startSkillRun: (w: string, r: Record<string, unknown>) => client.startSkillRun(w, r),
    } as TurnRuntime & SkillRuntime;
    const ac = new AbortController();
    const done = runWorkerLoop({ client, slots: 2, version: "t", pollWaitSeconds: 1, handler: makeHandler({ inference: "subscription", apiUrl: base }, rt) }, ac.signal);
    return { calls, stop: async () => (ac.abort(), done) };
  }

  it("a skills-tick starts a run for each due brief, and a second tick finds them already started", async () => {
    // The first run is held open, so the second tick finds its workflow id still taken.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const w = startWorker({ skillsDue: () => ({ notify: "U1", recaps: [], agendas: ["agenda-brief"], agendaVersion: 2 }), runSkill: () => gate });
    await upsertSchedule(t.pool, { id: "s1", agentId: "bot", poolId: "p1", skill: "skills-tick", cron: "*/5 * * * *", input: { agent: "bot" } });
    await t.pool.query("UPDATE schedule SET next_run_at = now() - interval '1 second'");
    await tickSchedules(t.pool);
    await until(async () => (await works()).filter((x) => x.payload.body === "run-skill").length === 1);
    const first = (await works()).find((x) => x.payload.body === "run-skill")!;
    expect(first.payload.input).toMatchObject({ agent: "bot", skill: "agenda-brief", notify: "U1", version: 2 });
    await until(async () => (await t.pool.query("SELECT state FROM work WHERE payload->>'body'='skills-tick'")).rows[0].state === "done");
    // The tick again, while that run is still open: the same workflow id, so nothing new starts.
    await t.pool.query("UPDATE schedule SET next_run_at = now() - interval '1 second'");
    await tickSchedules(t.pool);
    await until(async () => (await t.pool.query("SELECT count(*)::int n FROM work WHERE payload->>'body'='skills-tick' AND state='done'")).rows[0].n === 2);
    expect((await works()).filter((x) => x.payload.body === "run-skill" && x.payload.workflowId === first.payload.workflowId)).toHaveLength(1);
    release();
    await w.stop();
  });

  it("a run-skill item runs the body: a finished item is skipped, and the skill_run record ends", async () => {
    const w = startWorker({ skillRunStatus: () => ({ status: "done", attempts: 1 }) });
    await post("/v1/skill-runs", { workflowId: "skill:bot:U1:k1", run: { agent: "bot", skill: "drop-watch", itemKey: "k1", version: 1 } });
    await until(async () => (await t.pool.query("SELECT state FROM skill_run")).rows[0].state === "done");
    expect(w.calls.map((c) => c[0])).toEqual(["skillRunStatus"]); // skipped: nothing opened, nothing run
    await w.stop();
  });

  it("a run that fails is recorded by the body and ends failed", async () => {
    const w = startWorker({
      runSkill: () => {
        throw new Error("boom");
      },
    });
    await post("/v1/skill-runs", { workflowId: "skill:bot:U1:k2", run: { agent: "bot", skill: "drop-watch", itemKey: "k2", version: 1 } });
    await until(async () => (await t.pool.query("SELECT state FROM skill_run")).rows[0].state === "failed");
    expect((await works())[0]).toMatchObject({ state: "failed", error: expect.stringContaining("boom") });
    expect(w.calls.map((c) => c[0])).toContain("closeSkillRun");
    await w.stop();
  });

  it("an item with no known body fails with a clear error", async () => {
    const w = startWorker({});
    await t.pool.query(`INSERT INTO work (id, kind, pool_id, ref_id, payload) VALUES ('w1','skill_run','p1','r1','{"body":"nope"}')`);
    await until(async () => (await t.pool.query("SELECT state FROM work WHERE id='w1'")).rows[0].state === "failed");
    expect((await t.pool.query("SELECT error FROM work WHERE id='w1'")).rows[0].error).toContain('no Skill body "nope"');
    await w.stop();
  });
});

describe("PUT /v1/schedules/:agent", () => {
  const put = (agent: string, body: unknown, headers = H) => fetch(`${base}/v1/schedules/${agent}`, { method: "PUT", headers, body: JSON.stringify(body) });
  const row = (id: string, o: Record<string, unknown> = {}) => ({ id, skill: "skills-tick", cron: "*/5 * * * *", tz: "UTC", input: { agent: "bot" }, ...o });

  it("sets the agent's rows of a group with the pool from the token, and replaces them next time", async () => {
    expect((await put("bot", { group: "skills", rows: [row("skills:g1:every"), row("skills:g1:at:09:00", { cron: "0 9 * * *" })] })).status).toBe(200);
    expect((await t.pool.query("SELECT id, pool_id, agent_id FROM schedule ORDER BY id")).rows).toEqual([
      { id: "skills:g1:at:09:00", pool_id: "p1", agent_id: "bot" },
      { id: "skills:g1:every", pool_id: "p1", agent_id: "bot" },
    ]);
    await put("bot", { group: "skills", rows: [row("skills:g1:every")] });
    expect((await t.pool.query("SELECT count(*)::int n FROM schedule")).rows[0].n).toBe(1);
  });

  describe("a schedule id belongs to the pool and the agent that made it", () => {
    const B = { authorization: "Bearer w2", "content-type": "application/json" };
    beforeEach(async () => {
      await t.pool.query("INSERT INTO pool (id, name, token_hash) VALUES ('p2','two',$1)", [hashToken("w2")]);
      await t.pool.query(`INSERT INTO agent (id, pool_id, config) VALUES ('botB','p2','{"instructions":"x"}'), ('bot2','p1','{"instructions":"x"}')`);
    });
    const theRow = async (id: string) => (await t.pool.query("SELECT id, pool_id, agent_id, cron, tz, skill, enabled, input, next_run_at FROM schedule WHERE id = $1", [id])).rows[0];

    it("a worker of another pool that names this pool's schedule id is refused, and the row is not changed", async () => {
      expect((await put("bot", { group: "skills", rows: [row("skills:ax:every")] })).status).toBe(200);
      const before = await theRow("skills:ax:every");
      const r = await put("botB", { group: "skills", rows: [row("skills:ax:every", { cron: "0 3 * * *", input: { agent: "botB" } })] }, B);
      expect(r.status).toBe(409);
      expect((await r.json()).error.code).toBe("schedule_id_taken");
      expect(await theRow("skills:ax:every")).toEqual(before); // still pool p1, agent bot, cron */5
    });

    it("another agent of the same pool is refused too", async () => {
      await put("bot", { group: "skills", rows: [row("skills:ax:every")] });
      const before = await theRow("skills:ax:every");
      const r = await put("bot2", { group: "skills", rows: [row("skills:ax:every", { input: { agent: "bot2" } })] });
      expect(r.status).toBe(409);
      expect(await theRow("skills:ax:every")).toEqual(before);
    });

    it("a refused PUT changes nothing at all, not even its rows that were free (all or nothing), and does not touch this pool's other rows", async () => {
      await put("bot", { group: "skills", rows: [row("skills:ax:every"), row("skills:ax:at:09:00", { cron: "0 9 * * *" })] });
      const r = await put("botB", { group: "skills", rows: [row("skills:b:every"), row("skills:ax:every")] }, B);
      expect(r.status).toBe(409);
      expect(await theRow("skills:b:every")).toBeUndefined();
      expect((await t.pool.query("SELECT id FROM schedule WHERE pool_id = 'p1' ORDER BY id")).rows.map((x) => x.id)).toEqual(["skills:ax:at:09:00", "skills:ax:every"]);
    });

    it("the same agent can still change its own row", async () => {
      await put("bot", { group: "skills", rows: [row("skills:ax:every")] });
      expect((await put("bot", { group: "skills", rows: [row("skills:ax:every", { cron: "*/10 * * * *" })] })).status).toBe(200);
      expect((await theRow("skills:ax:every")).cron).toBe("*/10 * * * *");
    });
  });

  it("the body cannot name another pool or agent", async () => {
    await put("bot", { group: "skills", rows: [row("skills:g1:every", { poolId: "p9", agentId: "other" })] });
    expect((await t.pool.query("SELECT pool_id, agent_id FROM schedule")).rows).toEqual([{ pool_id: "p1", agent_id: "bot" }]);
  });

  it("answers 404 for an unknown agent, 400 for a bad cron or group, and 401 without the worker token", async () => {
    expect((await put("nope", { group: "skills", rows: [] })).status).toBe(404);
    expect((await put("bot", { group: "skills", rows: [row("skills:g1:every", { cron: "nope" })] })).status).toBe(400);
    expect((await put("bot", { group: "skills", rows: [row("drops:g1:every")] })).status).toBe(400);
    expect((await put("bot", { group: "other", rows: [] })).status).toBe(400);
    expect((await put("bot", { group: "skills", rows: [] }, { "content-type": "application/json" })).status).toBe(401);
  });
});

describe("a tick that is claimed late still runs for its scheduled time", () => {
  it("skillsDue gets the time of the schedule, not the time of the claim", async () => {
    let seen = 0;
    const calls: unknown[][] = [];
    const act = new Proxy({}, { get: (_t, name: string) => (name === "then" ? undefined : async (...a: unknown[]) => (calls.push([name, ...a]), name === "skillsDue" ? ((seen = (a[0] as { at: number }).at), { notify: "U1", recaps: [], agendas: [], agendaVersion: 1 }) : undefined)) });
    const client = new ApiClient(base, WORKER);
    const rt = { admit: async () => null, runTurn: async () => {}, postNotice: async () => {}, skillActs: async () => act as never, startSkillRun: (w: string, r: Record<string, unknown>) => client.startSkillRun(w, r) } as TurnRuntime & SkillRuntime;
    await t.pool.query(`INSERT INTO work (id, kind, pool_id, ref_id, payload) VALUES ('late','skill_run','p1','r','{"body":"skills-tick","agent":"bot","input":{"agent":"bot"},"scheduledAt":"2026-11-29T09:00:00.000Z"}')`);
    const ac = new AbortController();
    const done = runWorkerLoop({ client, slots: 1, version: "t", pollWaitSeconds: 1, handler: makeHandler({ inference: "subscription", apiUrl: base }, rt) }, ac.signal);
    await until(async () => (await t.pool.query("SELECT state FROM work WHERE id='late'")).rows[0].state === "done");
    ac.abort();
    await done;
    expect(seen).toBe(Date.parse("2026-11-29T09:00:00.000Z"));
  });
});
