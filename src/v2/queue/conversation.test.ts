import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { makeTestDb, type TestDb } from "../db/testdb";
import { getWork, heartbeatWork, finishWork, MAX_ATTEMPTS } from "./work";
import { enqueueMessage, claimNext, endTurn, sessionKeyBase, type NewMessage } from "./conversation";
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 }); // these tests share one Postgres with the other test files and wait for real polls, so a busy machine needs room

let t: TestDb;
beforeAll(async () => { t = await makeTestDb("conversation"); });
afterAll(async () => { await t.drop(); });
beforeEach(async () => {
  for (const tb of ["run_event", "message", "turn", "work", "conversation", "worker", "agent", "pool"]) await t.pool.query(`DELETE FROM ${tb}`);
  await t.pool.query("INSERT INTO pool (id, name) VALUES ('p1','one'), ('p2','two')");
});

const msg = (over: Partial<NewMessage> = {}): NewMessage => ({ conversationId: "C1", agentId: "bot", poolId: "p1", channel: "slack", userId: "U1", text: "hello", ...over });
/** Makes the merge window pass, as time would. */
const ready = (conv = "C1") => t.pool.query("UPDATE conversation SET ready_at = now() - interval '1 second' WHERE id = $1", [conv]);
const claim = (workerId = "w1", poolId = "p1") => claimNext(t.pool, { poolId, workerId });
const expire = (id: string) => t.pool.query("UPDATE work SET lease_until = now() - interval '1 second' WHERE id = $1", [id]);
const turnWork = async (state?: string) => (await t.pool.query("SELECT * FROM work WHERE kind='turn' AND ($1::text IS NULL OR state=$1) ORDER BY created_at", [state ?? null])).rows;

describe("enqueue", () => {
  it("stores the message, makes the conversation, and queues one turn", async () => {
    const r = await enqueueMessage(t.pool, msg());
    expect(r.kind).toBe("message");
    expect((await t.pool.query("SELECT agent_id, pool_id, channel FROM conversation WHERE id='C1'")).rows[0]).toEqual({ agent_id: "bot", pool_id: "p1", channel: "slack" });
    expect((await t.pool.query("SELECT count(*)::int n FROM message")).rows[0].n).toBe(1);
    expect(await turnWork("queued")).toHaveLength(1);
  });

  it("a conversation keeps its channel: a steer that names the agent's own channel does not move a Hub chat to Slack", async () => {
    await enqueueMessage(t.pool, msg({ conversationId: "hub:bot:u1", channel: "hub" }));
    // A Skill's steer (`ask`) says the agent's own channel, because it does not know the conversation's.
    await enqueueMessage(t.pool, msg({ conversationId: "hub:bot:u1", channel: "slack", fromSystem: true, text: "steer" }));
    expect((await t.pool.query("SELECT channel FROM conversation WHERE id = 'hub:bot:u1'")).rows[0].channel).toBe("hub");
  });

  it("a second message does not queue a second turn", async () => {
    await enqueueMessage(t.pool, msg());
    await enqueueMessage(t.pool, msg({ text: "more" }));
    expect(await turnWork("queued")).toHaveLength(1);
  });

  it("two messages at the same moment still make one turn", async () => {
    await Promise.all(Array.from({ length: 6 }, (_, i) => enqueueMessage(t.pool, msg({ text: `m${i}` }))));
    expect(await turnWork("queued")).toHaveLength(1);
    expect((await t.pool.query("SELECT count(*)::int n FROM message")).rows[0].n).toBe(6);
  });
});

describe("merge window", () => {
  it("waits 1.5 s after the message, so a claim right away finds nothing", async () => {
    await enqueueMessage(t.pool, msg());
    const ms = (await t.pool.query("SELECT extract(epoch FROM (ready_at - now()))::float8 s FROM conversation")).rows[0].s;
    expect(ms).toBeGreaterThan(0.8);
    expect(ms).toBeLessThanOrEqual(1.5);
    expect(await claim()).toBeNull();
  });

  it("is claimable when the window has passed", async () => {
    await enqueueMessage(t.pool, msg());
    await ready();
    expect(await claim()).toMatchObject({ kind: "turn" });
  });

  it("never waits more than 8 s from the first unread message", async () => {
    await enqueueMessage(t.pool, msg());
    await t.pool.query("UPDATE message SET received_at = now() - interval '7.5 seconds'");
    await enqueueMessage(t.pool, msg({ text: "late" }));
    const s = (await t.pool.query("SELECT extract(epoch FROM (ready_at - now()))::float8 s FROM conversation")).rows[0].s;
    expect(s).toBeLessThan(1);
  });
});

describe("claim", () => {
  it("takes all the messages of the user, joined, in order", async () => {
    await enqueueMessage(t.pool, msg({ text: "one" }));
    await enqueueMessage(t.pool, msg({ text: "two", media: ["/m/a.png"] }));
    await ready();
    const c = (await claim())!;
    expect(c.payload).toMatchObject({ conversation: "C1", agent: "bot", channel: "slack", user: "U1", text: "one\ntwo", mediaPaths: ["/m/a.png"], resume: false, afterInterruption: false });
    expect((await t.pool.query("SELECT count(*)::int n FROM message WHERE turn_id IS NULL")).rows[0].n).toBe(0);
    expect((await t.pool.query("SELECT state, user_id, worker_id FROM turn WHERE id=$1", [c.id])).rows[0]).toEqual({ state: "running", user_id: "U1", worker_id: "w1" });
  });

  it("takes the messages of ONE user, the one waiting longest; the other user's wait for the next turn", async () => {
    await enqueueMessage(t.pool, msg({ userId: "U1", text: "from one" }));
    await t.pool.query("UPDATE message SET received_at = now() - interval '2 seconds'");
    await enqueueMessage(t.pool, msg({ userId: "U2", text: "from two" }));
    await ready();
    const first = (await claim())!;
    expect(first.payload).toMatchObject({ user: "U1", text: "from one" });
    expect(await turnWork("queued")).toHaveLength(1); // the other user's turn is queued
    expect(await claim("w2")).toBeNull(); // and it waits: one running turn per conversation
    await finishWork(t.pool, first.id, "w1", { state: "done" });
    await endTurn(t.pool, first.id, { state: "done" });
    const second = (await claim("w2"))!;
    expect(second.payload).toMatchObject({ user: "U2", text: "from two" });
  });

  it("runs one turn at a time in a conversation, and conversations side by side", async () => {
    await enqueueMessage(t.pool, msg({ conversationId: "C1" }));
    await enqueueMessage(t.pool, msg({ conversationId: "C2" }));
    await t.pool.query("UPDATE conversation SET ready_at = now() - interval '1 second'");
    const a = await claim("w1");
    const b = await claim("w2");
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    expect(a!.payload).not.toEqual(b!.payload);
  });

  it("does not give a turn to another pool", async () => {
    await enqueueMessage(t.pool, msg());
    await ready();
    expect(await claim("w", "p2")).toBeNull();
  });

  it("hands the same payload to a retry and does not take the messages again", async () => {
    await enqueueMessage(t.pool, msg({ text: "once" }));
    await ready();
    const a = (await claim("w1"))!;
    await enqueueMessage(t.pool, msg({ userId: "U2", text: "later, other user" }));
    await expire(a.id);
    const b = (await claim("w2"))!;
    expect(b.id).toBe(a.id);
    expect(b.attempt).toBe(2);
    expect(b.payload).toEqual(a.payload);
  });
});

describe("steer, stop and new", () => {
  it("a new message from the same user cancels the running turn, and the next turn is told", async () => {
    await enqueueMessage(t.pool, msg({ text: "first" }));
    await ready();
    const a = (await claim("w1"))!;
    await enqueueMessage(t.pool, msg({ text: "no, I meant this" }));
    expect(await heartbeatWork(t.pool, a.id, "w1")).toEqual({ cancel: true });
    expect((await t.pool.query("SELECT state, error FROM turn WHERE id=$1", [a.id])).rows[0]).toEqual({ state: "cancelled", error: "steered" });
    expect(await claim("w2")).toBeNull(); // the old turn has not ended yet
    await finishWork(t.pool, a.id, "w1", { state: "cancelled" });
    await endTurn(t.pool, a.id, { state: "cancelled", partial: "I was saying" });
    await ready();
    const b = (await claim("w2"))!;
    expect(b.payload).toMatchObject({ text: "no, I meant this", afterInterruption: true, resume: true });
    expect((await t.pool.query("SELECT partial FROM turn WHERE id=$1", [a.id])).rows[0].partial).toBe("I was saying");
  });

  it("a message from another user does not cancel it", async () => {
    await enqueueMessage(t.pool, msg({ userId: "U1" }));
    await ready();
    const a = (await claim("w1"))!;
    await enqueueMessage(t.pool, msg({ userId: "U2", text: "me too" }));
    expect(await heartbeatWork(t.pool, a.id, "w1")).toEqual({ cancel: false });
    expect(await turnWork("queued")).toHaveLength(1);
  });

  it("/stop cancels the running turn and drops what waits", async () => {
    await enqueueMessage(t.pool, msg());
    await ready();
    const a = (await claim("w1"))!;
    await enqueueMessage(t.pool, msg({ userId: "U2", text: "waiting" }));
    const r = await enqueueMessage(t.pool, msg({ text: "/stop" }));
    expect(r).toMatchObject({ kind: "command", command: "stop", cancelledRunning: true });
    expect(await heartbeatWork(t.pool, a.id, "w1")).toEqual({ cancel: true });
    expect((await t.pool.query("SELECT error FROM turn WHERE id=$1", [a.id])).rows[0].error).toBe("stopped");
    expect(await turnWork("queued")).toHaveLength(0);
    expect((await t.pool.query("SELECT count(*)::int n FROM message WHERE turn_id IS NULL")).rows[0].n).toBe(0);
    expect((await t.pool.query("SELECT count(*)::int n FROM message WHERE text = '/stop'")).rows[0].n).toBe(0);
  });

  it("/stop with nothing running says so and does nothing", async () => {
    expect(await enqueueMessage(t.pool, msg({ text: "/stop" }))).toMatchObject({ kind: "command", cancelledRunning: false });
    expect(await turnWork()).toHaveLength(0);
  });

  it("/stop does not make the next turn an interrupted one", async () => {
    await enqueueMessage(t.pool, msg());
    await ready();
    const a = (await claim("w1"))!;
    await enqueueMessage(t.pool, msg({ text: "/stop" }));
    await finishWork(t.pool, a.id, "w1", { state: "cancelled" });
    await endTurn(t.pool, a.id, { state: "cancelled" });
    await enqueueMessage(t.pool, msg({ text: "start again" }));
    await ready();
    expect((await claim("w2"))!.payload).toMatchObject({ afterInterruption: false });
  });

  it("/new also starts a fresh session", async () => {
    await enqueueMessage(t.pool, msg({ text: "a" }));
    await ready();
    const a = (await claim())!;
    await finishWork(t.pool, a.id, "w1", { state: "done" });
    await endTurn(t.pool, a.id, { state: "done" });
    await enqueueMessage(t.pool, msg({ text: "b" }));
    await ready();
    const b = (await claim())!;
    expect(b.payload).toMatchObject({ resume: true, sessionKey: (a.payload as { sessionKey: string }).sessionKey });
    await finishWork(t.pool, b.id, "w1", { state: "done" });
    await endTurn(t.pool, b.id, { state: "done" });
    expect(await enqueueMessage(t.pool, msg({ text: "/new" }))).toMatchObject({ kind: "command", command: "new" });
    await enqueueMessage(t.pool, msg({ text: "c" }));
    await ready();
    const c = (await claim())!;
    expect(c.payload).toMatchObject({ resume: false });
    expect((c.payload as { sessionKey: string }).sessionKey).not.toBe((a.payload as { sessionKey: string }).sessionKey);
  });
});

describe("sessions", () => {
  it("each person has their own session in a conversation", async () => {
    expect(sessionKeyBase("C1", "U1")).not.toBe(sessionKeyBase("C1", "U2"));
    expect(sessionKeyBase("C1", "U1")).toBe("C1#U1");
    expect(sessionKeyBase("C1", undefined)).toBe("C1#platform");
    expect(sessionKeyBase("C1", "U 1/../x")).toBe("C1#U1x");
  });
});

describe("a turn that is lost", () => {
  it(`fails after ${MAX_ATTEMPTS} lost leases, and asks for a restart notice to the channel`, async () => {
    await enqueueMessage(t.pool, msg());
    await ready();
    let id = "";
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      const c = (await claim(`w${i}`))!;
      id = c.id;
      await expire(id);
    }
    expect(await claimNext(t.pool, { poolId: "p1", workerId: "w9", kinds: ["turn"] })).toBeNull();
    expect(await getWork(t.pool, id)).toMatchObject({ state: "failed", error: "worker_lost" });
    expect((await t.pool.query("SELECT state, error FROM turn WHERE id=$1", [id])).rows[0]).toEqual({ state: "failed", error: "worker_lost" });
    const notice = (await t.pool.query("SELECT payload, pool_id FROM work WHERE kind='notice'")).rows;
    expect(notice).toHaveLength(1);
    expect(notice[0]).toMatchObject({ pool_id: "p1", payload: { conversation: "C1", agent: "bot", channel: "slack", notice: "restart" } });
    // the conversation is free for the next message
    await enqueueMessage(t.pool, msg({ text: "again" }));
    await ready();
    expect((await claimNext(t.pool, { poolId: "p1", workerId: "w10", kinds: ["turn"] }))!.payload).toMatchObject({ text: "again" });
  });
});

describe("end of a turn", () => {
  it("stores the state, partial text and attempts, and frees the conversation", async () => {
    await enqueueMessage(t.pool, msg());
    await ready();
    const a = (await claim())!;
    await finishWork(t.pool, a.id, "w1", { state: "failed", error: "model_error: x" });
    await endTurn(t.pool, a.id, { state: "failed", error: "model_error: x", partial: "half" });
    expect((await t.pool.query("SELECT state, error, partial, attempts, ended_at FROM turn WHERE id=$1", [a.id])).rows[0]).toMatchObject({ state: "failed", error: "model_error: x", partial: "half", attempts: 1 });
    expect((await t.pool.query("SELECT open_turn_id FROM conversation WHERE id='C1'")).rows[0].open_turn_id).toBeNull();
  });
});
