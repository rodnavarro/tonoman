import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { makeTestDb, type TestDb } from "../db/testdb";
import { applyRoster, applyItem, pushEvents, pushRuns, loadOf, round, enrolPools, startCloudLink } from "./link";
import { seal, unseal } from "./seal";
import type { CloudClient, SyncAnswer } from "./client";

let t: TestDb;
beforeAll(async () => { t = await makeTestDb("cloudlink"); });
afterAll(async () => { await t.drop(); });
beforeEach(async () => {
  for (const tb of ["sealed_credential", "schedule", "cloud_cursor", "run_event", "turn", "message", "job", "skill_run", "work", "conversation", "worker", "agent", "pool"]) await t.pool.query(`DELETE FROM ${tb}`);
  await t.pool.query("INSERT INTO pool (id, name) VALUES ('p1','one'), ('p2','two')");
});

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const agent = (over: Record<string, unknown> = {}) => ({ guid: "nova", name: "Nova", model: "m1", tenant: "acme", ...over });

describe("seal", () => {
  const key = "ab".repeat(32);
  it("returns the secret with the right key, and refuses a wrong key or a bad one", () => {
    const s = seal("tpc_secret", key);
    expect(s.toString("utf8")).not.toContain("tpc_secret");
    expect(unseal(s, key)).toBe("tpc_secret");
    expect(() => unseal(s, "cd".repeat(32))).toThrow();
    expect(() => seal("x", "short")).toThrow();
  });
});

describe("applyRoster", () => {
  it("stores each agent's config exactly as Cloud sent it, and counts a change once", async () => {
    expect(await applyRoster(t.pool, "p1", { agents: [agent()] })).toBe(1);
    expect((await t.pool.query("SELECT config, config_version FROM agent WHERE id = 'nova'")).rows[0]).toEqual({ config: agent(), config_version: 1 });
    expect(await applyRoster(t.pool, "p1", { agents: [agent()] })).toBe(0);
    expect(await applyRoster(t.pool, "p1", { agents: [agent({ model: "m2" })] })).toBe(1);
    expect((await t.pool.query("SELECT config_version FROM agent WHERE id = 'nova'")).rows[0].config_version).toBe(2);
  });
  it("does not take over an agent of another pool", async () => {
    await applyRoster(t.pool, "p1", { agents: [agent()] });
    await applyRoster(t.pool, "p2", { agents: [agent({ model: "other" })] });
    expect((await t.pool.query("SELECT pool_id, config->>'model' AS model FROM agent WHERE id = 'nova'")).rows[0]).toEqual({ pool_id: "p1", model: "m1" });
  });
});

describe("applyItem", () => {
  const noTrace = async () => { throw new Error("no trace asked"); };
  it("a chat item becomes a message and a queued turn, once", async () => {
    await applyRoster(t.pool, "p1", { agents: [agent()] });
    const item = { id: ID(1), kind: "chat" as const, agentId: "nova", payload: { conversationId: "c1", userId: "ann", text: "hello" }, createdAt: "" };
    expect(await applyItem(t.pool, "p1", item, noTrace)).toBe(true);
    expect(await applyItem(t.pool, "p1", item, noTrace)).toBe(true); // sent again before the ack
    expect((await t.pool.query("SELECT text, user_id FROM message WHERE conversation_id = 'c1'")).rows).toEqual([{ text: "hello", user_id: "ann" }]);
    expect((await t.pool.query("SELECT count(*)::int AS n FROM work WHERE kind = 'turn' AND state = 'queued'")).rows[0].n).toBe(1);
  });
  it("a skill_run item becomes a queued skill_run work item", async () => {
    await applyItem(t.pool, "p1", { id: ID(2), kind: "skill_run", agentId: "nova", payload: { skill: "recap" }, createdAt: "" }, noTrace);
    const w = (await t.pool.query("SELECT kind, state, payload FROM work WHERE id = $1", [ID(2)])).rows[0];
    expect(w).toEqual({ kind: "skill_run", state: "queued", payload: { skill: "recap", agentId: "nova" } });
  });
  it("a trace request is answered from run_event, and another pool's run is not found", async () => {
    await t.pool.query("INSERT INTO work (id, kind, pool_id) VALUES ($1, 'turn', 'p1')", [ID(3)]);
    await t.pool.query("INSERT INTO run_event (work_id, seq, kind, body) VALUES ($1, 1, 'text', '{\"t\":\"hi\"}')", [ID(3)]);
    const answers: Array<[string, any]> = [];
    const answer = async (id: string, tr: unknown) => void answers.push([id, tr]);
    await applyItem(t.pool, "p1", { id: ID(4), kind: "trace_request", agentId: null, payload: { requestId: "r1", runKey: ID(3) }, createdAt: "" }, answer);
    await applyItem(t.pool, "p2", { id: ID(5), kind: "trace_request", agentId: null, payload: { requestId: "r2", runKey: ID(3) }, createdAt: "" }, answer);
    expect(answers[0]![1].events).toMatchObject([{ seq: 1, kind: "text", body: { t: "hi" } }]);
    expect(answers[1]![1]).toMatchObject({ events: [], notFound: true });
  });
  it("a schedules request is answered with this pool's schedules and their last run, and no other pool's", async () => {
    await t.pool.query("INSERT INTO work (id, kind, pool_id, state, ended_at) VALUES ($1,'skill_run','p1','done', now())", [ID(20)]);
    await t.pool.query("INSERT INTO schedule (id, agent_id, pool_id, skill, cron, tz, next_run_at, last_work_id, enabled) VALUES ('s1','nova','p1','recap','0 9 * * *','UTC', now() + interval '1 hour', $1, true), ('s2','x','p2','other','0 9 * * *','UTC', now(), null, true)", [ID(20)]);
    const answers: any[] = [];
    await applyItem(t.pool, "p1", { id: ID(21), kind: "schedules_request", agentId: null, payload: { requestId: "q1" }, createdAt: "" }, async (_id, a) => void answers.push(a));
    expect(answers[0].schedules).toHaveLength(1);
    expect(answers[0].schedules[0]).toMatchObject({ id: "s1", skill: "recap", cron: "0 9 * * *", enabled: true, lastState: "done" });
    expect(answers[0].schedules[0].nextRunAt).toBeTruthy();
  });
  it("leaves a kind it does not handle unacknowledged", async () => {
    expect(await applyItem(t.pool, "p1", { id: ID(6), kind: "chat", agentId: null, payload: {}, createdAt: "" }, noTrace)).toBe(false);
  });
});

describe("pushes", () => {
  it("sends a run summary without text, once per change, and the events after the cursor", async () => {
    await t.pool.query("INSERT INTO conversation (id, agent_id, pool_id, channel) VALUES ('c1','nova','p1','hub')");
    await t.pool.query(
      "INSERT INTO work (id, kind, pool_id, ref_id, state, started_at, ended_at, usage) VALUES ($1,'turn','p1','c1','done', now(), now(), '{\"inputTokens\":10,\"outputTokens\":5,\"costUsd\":0.01}')",
      [ID(7)],
    );
    await t.pool.query("INSERT INTO run_event (work_id, seq, kind, body) VALUES ($1, 1, 'text', '{}'), ($1, 2, 'done', '{}')", [ID(7)]);
    const runs: any[][] = [];
    const evs: any[][] = [];
    expect(await pushRuns(t.pool, "p1", { runs: async (r) => void runs.push(r) })).toBe(1);
    expect(runs[0]![0]).toMatchObject({ key: ID(7), agent: "nova", conversation: "c1", state: "done", tokensIn: 10, tokensOut: 5, costUsd: 0.01 });
    expect(JSON.stringify(runs)).not.toContain("hello");
    expect(await pushRuns(t.pool, "p1", { runs: async () => { throw new Error("sent twice"); } })).toBe(0);
    expect(await pushEvents(t.pool, "p1", { events: async (a, i, e, c) => void evs.push([a, i, e, c]) })).toBe(2);
    expect(evs[0]).toMatchObject(["nova", ID(7), [{ seq: 1 }, { seq: 2 }], "c1"]);
    expect(await pushEvents(t.pool, "p1", { events: async () => { throw new Error("sent twice"); } })).toBe(0);
  });
  it("another pool's work is not sent", async () => {
    await t.pool.query("INSERT INTO conversation (id, agent_id, pool_id, channel) VALUES ('c2','x','p2','hub')");
    await t.pool.query("INSERT INTO work (id, kind, pool_id, ref_id) VALUES ($1,'turn','p2','c2')", [ID(8)]);
    expect(await pushRuns(t.pool, "p1", { runs: async () => { throw new Error("leak"); } })).toBe(0);
  });
});

describe("loadOf", () => {
  it("counts live workers, queued and running work, and free slots", async () => {
    await t.pool.query("INSERT INTO worker (id, pool_id, slots) VALUES ('w1','p1',4), ('w2','p1',2)");
    await t.pool.query("INSERT INTO worker (id, pool_id, slots, last_seen_at) VALUES ('w3','p1',9, now() - interval '1 hour')");
    await t.pool.query("INSERT INTO work (id, kind, pool_id, state) VALUES ($1,'turn','p1','queued'), ($2,'turn','p1','running'), ($3,'turn','p1','running')", [ID(9), ID(10), ID(11)]);
    expect(await loadOf(t.pool, "p1")).toEqual({ workers: 2, queued: 1, running: 2, freeSlots: 4 });
  });
});

describe("round", () => {
  it("syncs, stores, acknowledges what it stored, and returns the version", async () => {
    const acked: string[][] = [];
    const answer: SyncAnswer = {
      version: "v9",
      roster: { agents: [agent()] },
      items: [
        { id: ID(12), kind: "chat", agentId: "nova", payload: { conversationId: "c9", text: "yo" }, createdAt: "" },
        { id: ID(13), kind: "chat", agentId: null, payload: {}, createdAt: "" },
      ],
    };
    const client = { sync: async () => answer, ack: async (ids: string[]) => void acked.push(ids), runs: async () => ({}), events: async () => ({}), trace: async () => ({}) } as unknown as CloudClient;
    expect(await round(t.pool, "p1", client, "", 0)).toEqual({ version: "v9", unstored: 1 });
    expect(acked).toEqual([[ID(12)]]);
    expect((await t.pool.query("SELECT count(*)::int AS n FROM agent")).rows[0].n).toBe(1);
  });
});

describe("enrolPools", () => {
  const env = { TONOMAN_SEAL_KEY: "ab".repeat(32), ENROL_ONE: "tpe_token" };
  it("exchanges the token once and seals the credential, never in clear text", async () => {
    const calls: string[] = [];
    const exchange = async (_u: string, tok: string) => (calls.push(tok), "tpc_credential");
    expect(await enrolPools(t.pool, "https://cloud.example", [{ name: "p1", cloudEnrolEnv: "ENROL_ONE" }, { name: "p2" }], env, "1", exchange)).toBe(1);
    expect(await enrolPools(t.pool, "https://cloud.example", [{ name: "p1", cloudEnrolEnv: "ENROL_ONE" }], env, "1", exchange)).toBe(0);
    expect(calls).toEqual(["tpe_token"]);
    const row = (await t.pool.query("SELECT sealed FROM sealed_credential WHERE pool_id = 'p1' AND name = 'cloud'")).rows[0];
    expect(row.sealed.toString("utf8")).not.toContain("tpc_credential");
    expect(unseal(row.sealed, env.TONOMAN_SEAL_KEY)).toBe("tpc_credential");
  });
});

describe("startCloudLink", () => {
  it("does not spin when Cloud keeps sending an item this runtime cannot store", async () => {
    // Cloud answers `sync` at once while an item is pending. An item the runtime cannot handle is never
    // acknowledged, so without a pause the loop would call Cloud as fast as it can.
    const key = "ab".repeat(32);
    await t.pool.query("INSERT INTO sealed_credential (pool_id, name, sealed) VALUES ('p1', 'cloud', $1)", [seal("tpc_x", key)]);
    let calls = 0;
    const client = {
      sync: async () => (calls++, { version: "v1", roster: null, items: [{ id: ID(30), kind: "teams", agentId: "nova", payload: { activity: {} }, createdAt: "" }] }),
      ack: async () => ({}), runs: async () => ({}), events: async () => ({}), trace: async () => ({}), heartbeat: async () => ({}),
    } as unknown as CloudClient;
    const stop = await startCloudLink(t.pool, { sealKey: key, version: "t" }, () => client);
    await new Promise((r) => setTimeout(r, 1200));
    stop();
    expect(calls).toBeGreaterThanOrEqual(1);
    expect(calls).toBeLessThanOrEqual(3);
  });
});
