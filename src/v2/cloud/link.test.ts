import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { makeTestDb, type TestDb } from "../db/testdb";
import { applyRoster, applyItem, pushEvents, pushRuns, loadOf, round, enrolPools, startCloudLink } from "./link";
import { CloudError } from "./client";
import { applyConfig } from "../api/config";
import { seal, unseal } from "./seal";
import type { CloudClient, SyncAnswer } from "./client";

let t: TestDb;
beforeAll(async () => { t = await makeTestDb("cloudlink"); });
afterAll(async () => { await t.drop(); });
beforeEach(async () => {
  for (const tb of ["job", "sealed_credential", "schedule", "cloud_cursor", "run_event", "turn", "message", "job", "skill_run", "work", "conversation", "worker", "agent", "pool"]) await t.pool.query(`DELETE FROM ${tb}`);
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
  it("a connection in the served entry (a login made in the Hub) changes the config and bumps the roster version, so a worker re-wires on its next refresh; the same list again changes nothing", async () => {
    const conn = (status: string, connectedAt: string | null) => ({ kind: "plaud", alias: "u1", scope: "per_person", accountId: "acc1", status, connectedAt });
    await applyRoster(t.pool, "p1", { agents: [agent({ connections: [] })] });
    const v = async () => (await t.pool.query("SELECT coalesce(max(config_version),0)::int AS v FROM agent WHERE pool_id = 'p1'")).rows[0].v as number;
    const v0 = await v();
    expect(await applyRoster(t.pool, "p1", { agents: [agent({ connections: [conn("connected", "2026-12-01T00:00:00.000Z")] })] })).toBe(1);
    expect(await v()).toBe(v0 + 1);
    expect(await applyRoster(t.pool, "p1", { agents: [agent({ connections: [conn("connected", "2026-12-01T00:00:00.000Z")] })] })).toBe(0); // the same: nothing moves
    expect(await v()).toBe(v0 + 1);
    expect(await applyRoster(t.pool, "p1", { agents: [agent({ connections: [conn("revoked", "2026-12-01T00:00:00.000Z")] })] })).toBe(1); // a disconnect moves it too
    expect(await v()).toBe(v0 + 2);
  });
  it("does not take over an agent of the standalone file, whichever pool names it", async () => {
    await applyConfig(t.pool, { pools: [{ name: "p1" }], agents: [{ id: "nova", pool: "p1", instructions: "file", model: "m1" }] }, {}, undefined);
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
  it("a skill_run item starts the run of one item, as the poll and `!skill` start it", async () => {
    await applyRoster(t.pool, "p1", { agents: [agent()] });
    const item = { id: ID(2), kind: "skill_run" as const, agentId: "nova", payload: { skill: "meeting-recap", item: "rec-1", user: "U1", force: false, requestedBy: "acct-1" }, createdAt: "" };
    expect(await applyItem(t.pool, "p1", item, noTrace)).toBe(true);
    const w = (await t.pool.query("SELECT kind, state, payload FROM work WHERE kind = 'skill_run'")).rows;
    expect(w).toHaveLength(1);
    expect(w[0]).toMatchObject({ state: "queued", payload: { body: "run-skill", agent: "nova", skill: "meeting-recap", input: { agent: "nova", itemKey: "rec-1", recordingId: "rec-1", user: "U1", trigger: "hub", requestedBy: "acct-1" } } });
    expect(w[0].payload.workflowId).toBe("skill:nova:U1:rec-1");
    expect((await t.pool.query("SELECT count(*)::int AS n FROM skill_run")).rows[0].n).toBe(1);
    expect(await applyItem(t.pool, "p1", item, noTrace)).toBe(true); // sent again before the ack: still one run
    expect((await t.pool.query("SELECT count(*)::int AS n FROM work WHERE kind = 'skill_run'")).rows[0].n).toBe(1);
  });
  it("a skill_run item for a Skill this runtime does not have is acknowledged and starts nothing", async () => {
    await applyRoster(t.pool, "p1", { agents: [agent()] });
    expect(await applyItem(t.pool, "p1", { id: ID(50), kind: "skill_run", agentId: "nova", payload: { skill: "no-such-skill", item: "x" }, createdAt: "" }, noTrace)).toBe(true);
    expect((await t.pool.query("SELECT count(*)::int AS n FROM work WHERE kind = 'skill_run'")).rows[0].n).toBe(0);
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
  it("a chat item for a disabled agent is acked (true) and not queued; for an agent that is enabled again it is queued", async () => {
    await applyRoster(t.pool, "p1", { agents: [agent()] });
    await t.pool.query("UPDATE agent SET enabled = false WHERE id = 'nova'");
    const item = { id: ID(7), kind: "chat" as const, agentId: "nova", payload: { conversationId: "c7", userId: "ann", text: "hello" }, createdAt: "" };
    expect(await applyItem(t.pool, "p1", item, noTrace)).toBe(true); // acked, so Cloud does not send it again
    expect([(await t.pool.query("SELECT 1 FROM message")).rowCount, (await t.pool.query("SELECT 1 FROM conversation")).rowCount, (await t.pool.query("SELECT 1 FROM work WHERE kind = 'turn'")).rowCount]).toEqual([0, 0, 0]);
    await t.pool.query("UPDATE agent SET enabled = true WHERE id = 'nova'");
    expect(await applyItem(t.pool, "p1", { ...item, id: ID(8) }, noTrace)).toBe(true);
    expect((await t.pool.query("SELECT 1 FROM message")).rowCount).toBe(1);
  });
  it("a chat item for an agent this pool does not have is acked and not queued", async () => {
    expect(await applyItem(t.pool, "p1", { id: ID(9), kind: "chat", agentId: "nobody", payload: { text: "x" }, createdAt: "" }, noTrace)).toBe(true);
    expect((await t.pool.query("SELECT 1 FROM message")).rowCount).toBe(0);
  });
  it("a skill_run item for a disabled agent is acked and not queued", async () => {
    await applyRoster(t.pool, "p1", { agents: [agent()] });
    await t.pool.query("UPDATE agent SET enabled = false WHERE id = 'nova'");
    expect(await applyItem(t.pool, "p1", { id: ID(10), kind: "skill_run", agentId: "nova", payload: { skill: "recap" }, createdAt: "" }, noTrace)).toBe(true);
    expect((await t.pool.query("SELECT 1 FROM work")).rowCount).toBe(0);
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
    await t.pool.query("INSERT INTO run_event (work_id, seq, kind, body) VALUES ($1, 1, 'reply', '{}'), ($1, 2, 'error', '{}')", [ID(7)]);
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
      sync: async () => (calls++, { version: "v1", roster: null, items: [{ id: ID(30), kind: "chat", agentId: null, payload: {}, createdAt: "" }] }),
      ack: async () => ({}), runs: async () => ({}), events: async () => ({}), trace: async () => ({}), heartbeat: async () => ({}),
    } as unknown as CloudClient;
    const stop = await startCloudLink(t.pool, { sealKey: key, version: "t" }, () => client);
    await new Promise((r) => setTimeout(r, 1200));
    stop();
    expect(calls).toBeGreaterThanOrEqual(1);
    expect(calls).toBeLessThanOrEqual(3);
  });
});

const turnWork = async (id: string, conv: string, channel: string, agent: string, pool = "p1") => {
  await t.pool.query("INSERT INTO conversation (id, agent_id, pool_id, channel) VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO NOTHING", [conv, agent, pool, channel]);
  await t.pool.query("INSERT INTO work (id, kind, pool_id, ref_id, state, started_at, ended_at) VALUES ($1,'turn',$2,$3,'done', now(), now())", [id, pool, conv]);
};
const ev = (work: string, seq: number, kind: string, body: object = {}) => t.pool.query("INSERT INTO run_event (work_id, seq, kind, body) VALUES ($1,$2,$3,$4)", [work, seq, kind, JSON.stringify(body)]);

describe("a retried attempt does not reach the chat", () => {
  it("does not send the error of one attempt, and sends the error of the turn", async () => {
    await turnWork(ID(50), "hub:nova:bob", "hub", "nova");
    await ev(ID(50), 1, "prompt", { text: "p" });
    await ev(ID(50), 2, "error", { message: "claude turn failed (error_during_execution)", attempt: true });
    await ev(ID(50), 3, "reply", { op: "send", id: "r", text: "2 plus 2 is 4." });
    const calls: any[][] = [];
    await pushEvents(t.pool, "p1", { events: async (a, i, e, c) => void calls.push([a, i, e, c]) });
    expect(calls[0]![2].map((e: any) => e.kind)).toEqual(["reply"]);
    await ev(ID(50), 4, "error", { message: "the turn failed" });
    const later: any[][] = [];
    await pushEvents(t.pool, "p1", { events: async (a, i, e, c) => void later.push([a, i, e, c]) });
    expect(later[0]![2].map((e: any) => e.kind)).toEqual(["error"]);
  });
});

describe("TRACES-STAY-HOME: what is pushed to Cloud", () => {
  it("sends only the reply and error events of Hub chat: a Slack turn, a job and a skill run send nothing", async () => {
    await turnWork(ID(40), "hub:nova:ann", "hub", "nova");
    await turnWork(ID(41), "C123:ts", "slack", "nova");
    await t.pool.query("INSERT INTO work (id, kind, pool_id, state) VALUES ($1,'job','p1','done'), ($2,'skill_run','p1','done')", [ID(42), ID(43)]);
    await t.pool.query("INSERT INTO job (id, pool_id, agent_id, idempotency_key, request_hash, work_id) VALUES ('j1','p1','nova','k','h',$1)", [ID(42)]);
    for (const w of [ID(40), ID(41), ID(42), ID(43)]) {
      await ev(w, 1, "prompt", { text: "SECRET PROMPT" });
      await ev(w, 2, "tool", { output: "SECRET TOOL OUTPUT" });
      await ev(w, 3, "reply", { op: "send", id: "r", text: "answer" });
    }
    await ev(ID(40), 4, "error", { message: "failed" });
    const calls: any[][] = [];
    await pushEvents(t.pool, "p1", { events: async (a, i, e, c) => void calls.push([a, i, e, c]) });
    expect(calls).toHaveLength(1);
    expect(calls[0]![1]).toBe(ID(40));
    expect(calls[0]![2].map((e: any) => e.kind)).toEqual(["reply", "error"]);
    expect(JSON.stringify(calls)).not.toContain("SECRET");
    // The cursor moved past every scanned row: nothing is scanned again.
    expect(await pushEvents(t.pool, "p1", { events: async () => { throw new Error("scanned again"); } })).toBe(0);
  });
});

describe("one agent Cloud does not know does not wedge the link", () => {
  it("skips what Cloud refuses with 404, sends the rest, and moves the cursor past both", async () => {
    await turnWork(ID(50), "hub:nova:ann", "hub", "nova");
    await turnWork(ID(51), "hub:ghost:ann", "hub", "ghost");
    for (const w of [ID(50), ID(51)]) await ev(w, 1, "reply", { op: "send", id: "r", text: "x" });
    const sent: string[] = [];
    const client = {
      events: async (agent: string) => { if (agent === "ghost") throw new CloudError(404, "events"); sent.push(agent); },
      runs: async (runs: any[]) => { if (runs.every((r) => r.agent === "ghost")) throw new CloudError(404, "runs"); sent.push(...runs.map((r) => r.agent)); },
    };
    await pushEvents(t.pool, "p1", client);
    await pushRuns(t.pool, "p1", client);
    expect(sent).toEqual(["nova", "nova"]);
    expect(await pushEvents(t.pool, "p1", { events: async () => { throw new Error("again"); } })).toBe(0);
    expect(await pushRuns(t.pool, "p1", { runs: async () => { throw new Error("again"); } })).toBe(0);
  });

  it("keeps the cursor before a send that failed for another reason, and retries it", async () => {
    await turnWork(ID(52), "hub:nova:ann", "hub", "nova");
    await ev(ID(52), 1, "reply", { op: "send", id: "r", text: "x" });
    await expect(pushEvents(t.pool, "p1", { events: async () => { throw new CloudError(500, "events"); } })).rejects.toThrow();
    const got: string[] = [];
    await pushEvents(t.pool, "p1", { events: async (a) => void got.push(a) });
    expect(got).toEqual(["nova"]);
  });

  it("round does not throw when a push fails, and still returns the version", async () => {
    await turnWork(ID(53), "hub:nova:ann", "hub", "nova");
    await ev(ID(53), 1, "reply", { op: "send", id: "r", text: "x" });
    const client = { sync: async () => ({ version: "v7", roster: null, items: [] }), ack: async () => ({}), runs: async () => { throw new CloudError(500, "runs"); }, events: async () => { throw new CloudError(500, "events"); }, trace: async () => ({}) } as unknown as CloudClient;
    expect(await round(t.pool, "p1", client, "", 0)).toEqual({ version: "v7", unstored: 0 });
  });

  it("sends the heartbeat even when every round throws", async () => {
    const key = "ab".repeat(32);
    await t.pool.query("INSERT INTO sealed_credential (pool_id, name, sealed) VALUES ('p1','cloud',$1)", [seal("tpc_x", key)]);
    let beats = 0;
    const client = { sync: async () => { throw new Error("cloud down"); }, heartbeat: async () => void beats++ } as unknown as CloudClient;
    const stop = await startCloudLink(t.pool, { sealKey: key, version: "t", heartbeatMs: 100 }, () => client);
    await new Promise((r) => setTimeout(r, 450));
    stop();
    expect(beats).toBeGreaterThanOrEqual(2);
  });
});

describe("the roster removes agents it no longer names", () => {
  const cloudAgent = (guid: string, over: object = {}) => ({ guid, name: guid, ...over });
  const state = async (id: string) => (await t.pool.query("SELECT pool_id, enabled, source, config_version FROM agent WHERE id = $1", [id])).rows[0];

  it("disables a Cloud agent that left the roster, bumps the version, and brings it back when it returns", async () => {
    await applyRoster(t.pool, "p1", { agents: [cloudAgent("a1"), cloudAgent("a2")] });
    const v0 = (await t.pool.query("SELECT max(config_version)::int AS v FROM agent WHERE pool_id = 'p1'")).rows[0].v;
    await applyRoster(t.pool, "p1", { agents: [cloudAgent("a1")] });
    expect(await state("a2")).toMatchObject({ enabled: false, source: "cloud" });
    expect((await t.pool.query("SELECT max(config_version)::int AS v FROM agent WHERE pool_id = 'p1'")).rows[0].v).toBeGreaterThan(v0);
    await applyRoster(t.pool, "p1", { agents: [cloudAgent("a1"), cloudAgent("a2")] });
    expect(await state("a2")).toMatchObject({ enabled: true });
  });

  it("never disables an agent that comes from the standalone file, and the file does not take a Cloud agent", async () => {
    await applyConfig(t.pool, { pools: [{ name: "p1" }], agents: [{ id: "filebot", pool: "p1", instructions: "hi" }] }, {}, undefined);
    await applyRoster(t.pool, "p1", { agents: [cloudAgent("a1")] });
    expect(await state("filebot")).toMatchObject({ enabled: true, source: "file" });
    await applyRoster(t.pool, "p1", { agents: [cloudAgent("filebot", { model: "cloud-model" })] }); // a name clash: the file wins
    expect((await t.pool.query("SELECT config FROM agent WHERE id = 'filebot'")).rows[0].config.instructions).toBe("hi");
    await applyConfig(t.pool, { pools: [{ name: "p1" }], agents: [{ id: "a1", pool: "p1", instructions: "from file" }] }, {}, undefined);
    expect((await t.pool.query("SELECT config FROM agent WHERE id = 'a1'")).rows[0].config.guid).toBe("a1"); // still Cloud's
  });

  it("a move between two pools of one runtime ends on the new pool, in either order", async () => {
    await t.pool.query("INSERT INTO pool (id, name) VALUES ('p3','three') ON CONFLICT DO NOTHING");
    for (const order of [["p1", "p3"], ["p3", "p1"]]) {
      await t.pool.query("DELETE FROM agent WHERE id = 'mv'");
      await applyRoster(t.pool, "p1", { agents: [cloudAgent("mv")] });
      for (const pool of order) await applyRoster(t.pool, pool, { agents: pool === "p3" ? [cloudAgent("mv")] : [] });
      expect(await state("mv")).toMatchObject({ pool_id: "p3", enabled: true });
    }
  });

  it("a disabled agent takes no job and is not in the worker's roster", async () => {
    await applyRoster(t.pool, "p1", { agents: [cloudAgent("a1")] });
    await applyRoster(t.pool, "p1", { agents: [] });
    const { rosterAgents, agentTakesJobs } = await import("../db/agents");
    expect((await rosterAgents(t.pool, "p1")).map((a) => a.id)).not.toContain("a1");
    expect(await agentTakesJobs(t.pool, "p1", "a1")).toBe(false);
  });
});

describe("TONOMAN_SEAL_KEY", () => {
  it("startCloudLink fails at once when a sealed credential exists and the key is missing or wrong", async () => {
    await t.pool.query("INSERT INTO sealed_credential (pool_id, name, sealed) VALUES ('p1','cloud',$1)", [seal("tpc_x", "ab".repeat(32))]);
    const make = () => ({}) as CloudClient;
    await expect(startCloudLink(t.pool, { sealKey: undefined, version: "t" }, make)).rejects.toThrow(/TONOMAN_SEAL_KEY/);
    await expect(startCloudLink(t.pool, { sealKey: "cd".repeat(32), version: "t" }, make)).rejects.toThrow();
  });

  it("enrolPools throws without the key, and stores nothing", async () => {
    await expect(enrolPools(t.pool, "https://cloud.example", [{ name: "p1", cloudEnrolEnv: "ENROL_X" }], { ENROL_X: "tpe_t" }, "1", async () => "tpc_cred")).rejects.toThrow(/TONOMAN_SEAL_KEY/);
    expect((await t.pool.query("SELECT count(*)::int AS n FROM sealed_credential")).rows[0].n).toBe(0);
  });
});

const OFF_TEXT = "This agent is switched off.";
describe("a Hub chat item for a disabled agent is answered, not dropped in silence", () => {
  const noTrace = async () => { throw new Error("no trace asked"); };
  const chat = (n: number, over: Record<string, unknown> = {}) => ({ id: ID(n), kind: "chat" as const, agentId: "nova", payload: { conversationId: "c1", userId: "ann", text: "hello" }, createdAt: "", ...over });
  const pushed = async () => {
    const calls: any[][] = [];
    await pushEvents(t.pool, "p1", { events: async (a, i, e, c) => void calls.push([a, i, e, c]) });
    return calls;
  };
  beforeEach(async () => {
    await applyRoster(t.pool, "p1", { agents: [agent()] });
    await t.pool.query("UPDATE agent SET enabled = false WHERE id = 'nova'");
  });

  it("the item is acked, nothing is queued, and the Hub gets one reply in that conversation: 'This agent is switched off.'", async () => {
    expect(await applyItem(t.pool, "p1", chat(1), noTrace)).toBe(true);
    for (const tb of ["conversation", "message", "turn"]) expect((await t.pool.query(`SELECT 1 FROM ${tb}`)).rowCount, tb).toBe(0);
    expect((await t.pool.query("SELECT 1 FROM work WHERE state IN ('queued','running')")).rowCount).toBe(0); // no worker has anything to do
    const calls = await pushed();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject(["nova", expect.any(String), [{ seq: 1, kind: "reply", body: { op: "send", conversation: "c1", text: OFF_TEXT } }], "c1"]);
  });

  it("the same item sent again before the ack gives one reply, not two", async () => {
    await applyItem(t.pool, "p1", chat(2), noTrace);
    await applyItem(t.pool, "p1", chat(2), noTrace);
    expect(await pushed()).toHaveLength(1);
    expect((await t.pool.query("SELECT count(*)::int n FROM run_event")).rows[0].n).toBe(1);
  });

  it("two messages are two replies", async () => {
    await applyItem(t.pool, "p1", chat(3), noTrace);
    await applyItem(t.pool, "p1", chat(4), noTrace);
    expect((await pushed()).map((c) => c[2][0].body.text)).toEqual([OFF_TEXT, OFF_TEXT]);
  });

  it("an agent this pool does not have gets no reply (it is not 'switched off'), and a Teams item gets none (it has no Hub)", async () => {
    await applyItem(t.pool, "p1", chat(5, { agentId: "nobody" }), noTrace);
    await applyItem(t.pool, "p1", { id: ID(6), kind: "teams", agentId: "nova", payload: { activity: { type: "message", text: "x" } }, createdAt: "" }, noTrace);
    expect((await t.pool.query("SELECT 1 FROM run_event")).rowCount).toBe(0);
  });

  it("an agent of ANOTHER pool, which is switched off there, gets no reply here: the answer would tell this person that the agent exists", async () => {
    await t.pool.query("INSERT INTO pool (id, name) VALUES ('p9','nine') ON CONFLICT DO NOTHING");
    await t.pool.query("INSERT INTO agent (id, pool_id, config, enabled) VALUES ('elsewhere','p9','{}',false)");
    expect(await applyItem(t.pool, "p1", chat(7, { agentId: "elsewhere" }), noTrace)).toBe(true); // still acked and dropped
    expect((await t.pool.query("SELECT 1 FROM run_event")).rowCount).toBe(0);
    expect((await t.pool.query("SELECT 1 FROM work WHERE pool_id = 'p1'")).rowCount).toBe(0);
    expect(await pushed()).toHaveLength(0);
  });

  it("an agent that is enabled gets its turn, and no 'switched off' reply", async () => {
    await t.pool.query("UPDATE agent SET enabled = true WHERE id = 'nova'");
    await applyItem(t.pool, "p1", chat(7), noTrace);
    expect((await t.pool.query("SELECT 1 FROM work WHERE kind = 'turn'")).rowCount).toBe(1);
    expect((await t.pool.query("SELECT 1 FROM run_event")).rowCount).toBe(0);
  });

  it("the reply is for this pool: another pool's push does not send it", async () => {
    await applyItem(t.pool, "p1", chat(8), noTrace);
    expect(await pushEvents(t.pool, "p2", { events: async () => { throw new Error("leak"); } })).toBe(0);
  });

  it("the reply is not counted as a run, and is not load", async () => {
    await applyItem(t.pool, "p1", chat(9), noTrace);
    expect(await pushRuns(t.pool, "p1", { runs: async () => { throw new Error("a notice is not a run"); } })).toBe(0);
    expect(await loadOf(t.pool, "p1")).toMatchObject({ queued: 0, running: 0 });
  });
});
