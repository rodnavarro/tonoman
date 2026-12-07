import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { makeTestDb, type TestDb } from "../db/testdb";
import { createApi, hashToken } from "../api/server";
import { createRunRoutes } from "../runs/routes";
import { claimNext } from "../queue/conversation";
import { ApiClient } from "./client";
import { runWorkerLoop } from "./loop";
import { makeHandler } from "./main";
import type { TurnRuntime } from "./turns";
import { RESTART_NOTE } from "../../turnfailure";
import { currentTurn } from "../../worker/turncontext";
import { sessionIdOf, configFromRoster } from "./runtime";
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 }); // these tests share one Postgres with the other test files and wait for real polls, so a busy machine needs room

let t: TestDb;
let srv: Server;
let base: string;
const WORKER = "worker-token";
const H = { authorization: `Bearer ${WORKER}`, "content-type": "application/json" };

beforeAll(async () => {
  t = await makeTestDb("turns");
  srv = createApi({ db: t.pool, turnKey: "aa".repeat(32), cloudApiUrl: "http://cloud.test", extraRoutes: [createRunRoutes(t.pool)] });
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
  for (const tb of ["run_event", "message", "turn", "work", "conversation", "worker", "agent", "pool"]) await t.pool.query(`DELETE FROM ${tb}`);
  await t.pool.query("INSERT INTO pool (id, name, token_hash, app_token_hash) VALUES ('p1','one',$1,$2)", [hashToken(WORKER), hashToken("app-token")]);
  await t.pool.query(`INSERT INTO agent (id, pool_id, config) VALUES ('bot','p1','{"instructions":"x","config":{"channel":"slack"}}')`);
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(f: () => Promise<boolean>, ms = 15_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await f()) return;
    await sleep(50);
  }
  throw new Error("timed out waiting");
}
const send = (o: Record<string, unknown>) =>
  fetch(base + "/v1/messages", { method: "POST", headers: H, body: JSON.stringify({ agent: "bot", conversation: "C1", channel: "slack", user: "U1", text: "hi", ...o }) });
const ready = () => t.pool.query("UPDATE conversation SET ready_at = now() - interval '1 second'");

/** A runtime whose pieces the test sets. */
function runtime(over: Partial<TurnRuntime> = {}) {
  const calls = { turns: [] as { input: Record<string, unknown>; session: { key: string; resume: boolean } }[], notices: [] as Record<string, unknown>[] };
  const rt: TurnRuntime = {
    admit: async () => ({ admitted: true }),
    runTurn: async (input, session) => void calls.turns.push({ input: input as unknown as Record<string, unknown>, session }),
    postNotice: async (n) => void calls.notices.push(n as unknown as Record<string, unknown>),
    ...over,
  };
  return { rt, calls };
}
function startWorker(rt: TurnRuntime) {
  const ac = new AbortController();
  const done = runWorkerLoop({ client: new ApiClient(base, WORKER), slots: 2, version: "t", pollWaitSeconds: 1, handler: makeHandler({ inference: "subscription", apiUrl: base }, rt) }, ac.signal);
  return async () => {
    ac.abort();
    await done;
  };
}
const turnState = async () => (await t.pool.query("SELECT state, error, partial FROM turn ORDER BY created_at DESC LIMIT 1")).rows[0];

describe("POST /v1/messages", () => {
  it("queues a message for an agent of the pool", async () => {
    const r = await send({});
    expect(r.status).toBe(202);
    expect(await r.json()).toMatchObject({ kind: "message", steered: false });
    expect((await t.pool.query("SELECT text, user_id FROM message")).rows[0]).toEqual({ text: "hi", user_id: "U1" });
  });

  it("refuses an unknown agent, a missing field and a call without the worker token", async () => {
    expect((await send({ agent: "nope" })).status).toBe(404);
    expect((await send({ conversation: undefined })).status).toBe(400);
    expect((await fetch(base + "/v1/messages", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(401);
  });

  it("keeps what a Skill message draws on, and that it came from the platform", async () => {
    await send({ fromSystem: true, drewOn: ["brain-1"] });
    await ready();
    expect((await claimNext(t.pool, { poolId: "p1", workerId: "w" }))!.payload).toMatchObject({ fromSystem: true, drewOn: ["brain-1"] });
  });
});

describe("a turn on the worker", () => {
  it("runs the turn with the queue text and session, and ends the turn row done; the next turn resumes", async () => {
    const { rt, calls } = runtime();
    const stop = startWorker(rt);
    await send({ text: "first", media: ["/m/a.png"] });
    await ready();
    await until(async () => (await turnState())?.state === "done");
    expect(calls.turns[0]).toMatchObject({ input: { agent: "bot", conversation: "C1", channel: "slack", user: "U1", text: "first", mediaPaths: ["/m/a.png"] }, session: { key: "C1#U1", resume: false } });
    await send({ text: "second" });
    await ready();
    await until(async () => calls.turns.length === 2);
    expect(calls.turns[1].session).toMatchObject({ key: "C1#U1", resume: true });
    await stop();
  });

  it("a message the gates stop starts no turn, and the item is done", async () => {
    const { rt, calls } = runtime({ admit: async () => ({ admitted: false, why: "no_access" }) });
    const stop = startWorker(rt);
    await send({});
    await ready();
    await until(async () => (await turnState())?.state === "done");
    expect(calls.turns).toHaveLength(0);
    await stop();
  });

  it("gives the gates the way to ask Cloud's policy gate, from the turn's own token (#401)", async () => {
    const seen: unknown[] = [];
    const { rt } = runtime({ admit: async (_a, _e, cloud) => (seen.push(cloud), { admitted: true }) });
    const stop = startWorker(rt);
    await send({});
    await ready();
    await until(async () => (await turnState())?.state === "done");
    expect(seen).toEqual([{ apiUrl: "http://cloud.test", token: expect.stringMatching(/^tt1\./) }]);
    await stop();
  });

  it("an agent that is not in the roster fails the turn", async () => {
    const { rt } = runtime({ admit: async () => null });
    const stop = startWorker(rt);
    await send({});
    await ready();
    await until(async () => (await turnState())?.state === "failed");
    expect((await turnState()).error).toContain('no agent "bot"');
    await stop();
  });

  it("a turn that throws tells the channel and fails; a login failure says which login", async () => {
    let boom = new Error("model said no");
    const { rt, calls } = runtime({
      runTurn: async () => {
        throw boom;
      },
    });
    const stop = startWorker(rt);
    await send({});
    await ready();
    await until(async () => (await turnState())?.state === "failed");
    expect(calls.notices[0]).toMatchObject({ agent: "bot", conversation: "C1", channel: "slack" });
    expect(String(calls.notices[0].text)).toContain("model said no");
    // The turn's own failure is an `error` event of the work item (the chat pushes it); it is not the error of one attempt.
    const errors = (await t.pool.query("SELECT body FROM run_event WHERE kind = 'error'")).rows.map((r) => r.body);
    expect(errors).toEqual([{ message: "model said no" }]);
    boom = new Error("Not logged in · Please run /login");
    await send({ text: "again" });
    await ready();
    await until(async () => calls.notices.length === 2);
    expect(calls.notices[1].authFailure).toMatchObject({ user: "U1" });
    await stop();
  });

  it("a new message from the same person cancels the turn: the turn code sees the cancel", async () => {
    let sawCancel = false;
    let started = false;
    const { rt } = runtime({
      runTurn: async () => {
        started = true;
        await new Promise<void>((resolve) => currentTurn().cancellationSignal.addEventListener("abort", () => resolve(), { once: true }));
        await currentTurn().cancelled.catch(() => (sawCancel = true));
      },
    });
    const stop = startWorker(rt);
    await send({ text: "long question" });
    await ready();
    await until(async () => started);
    await send({ text: "no, wait" });
    await until(async () => (await t.pool.query("SELECT 1 FROM turn WHERE state = 'cancelled'")).rowCount === 1);
    await until(async () => sawCancel);
    expect((await t.pool.query("SELECT error FROM turn WHERE state='cancelled'")).rows[0].error).toBe("steered");
    await stop();
  });

  it("the channel address saved with the conversation is adopted before the gates, and before a notice", async () => {
    const order: string[] = [];
    const ref = { serviceUrl: "https://x.test/", conversationId: "C1" };
    const { rt } = runtime({
      adopt: async (agent, conversation, r) => void order.push(`adopt ${agent} ${conversation} ${JSON.stringify(r)}`),
      admit: async () => (order.push("admit"), { admitted: true }),
      postNotice: async () => void order.push("notice"),
    });
    const stop = startWorker(rt);
    await send({ text: "hi" });
    await t.pool.query("UPDATE conversation SET channel_ref = $1", [JSON.stringify(ref)]);
    await ready();
    await until(async () => order.includes("admit"));
    expect(order.slice(0, 2)).toEqual([`adopt bot C1 ${JSON.stringify(ref)}`, "admit"]);
    await t.pool.query(`INSERT INTO work (id, kind, pool_id, ref_id, payload) VALUES ('n2','notice','p1','C1',$1)`, [JSON.stringify({ conversation: "C1", agent: "bot", channel: "slack", channelRef: ref, notice: "restart" })]);
    await until(async () => order.includes("notice"));
    expect(order.slice(-2)).toEqual([`adopt bot C1 ${JSON.stringify(ref)}`, "notice"]);
    await stop();
  });

  it("the adopt, the gates, the turn and the notice of one item all run inside one scope of the runtime", async () => {
    let open = 0, scopes = 0;
    const channels: string[] = [];
    const inside: boolean[] = [];
    const { rt } = runtime({
      scope: async (channel, fn) => { scopes++; open++; channels.push(channel); try { return await fn(); } finally { open--; } },
      adopt: async () => void inside.push(open > 0),
      admit: async () => (inside.push(open > 0), { admitted: true }),
      runTurn: async () => { inside.push(open > 0); throw new Error("boom"); },
      postNotice: async () => void inside.push(open > 0),
    });
    const stop = startWorker(rt);
    await send({ text: "hi" });
    await t.pool.query("UPDATE conversation SET channel_ref = '{\"a\":1}'");
    await ready();
    await until(async () => inside.length === 4);
    expect(inside).toEqual([true, true, true, true]);
    expect(scopes).toBe(1);
    expect(channels).toEqual(["slack"]); // the conversation's channel, which the item carries
    await stop();
  });

  it("a Slack conversation key loses the agent's prefix before the gates, the turn and the notice see it", async () => {
    const seen: string[] = [];
    const { rt } = runtime({
      admit: async (_a, env) => (seen.push(`admit ${env.conversation}`), { admitted: true }),
      runTurn: async (input) => { seen.push(`turn ${input.conversation}`); throw new Error("boom"); },
      postNotice: async (n) => void seen.push(`notice ${n.conversation}`),
    });
    const stop = startWorker(rt);
    await send({ conversation: "bot:T1:C9" });
    await ready();
    await until(async () => seen.length === 3);
    expect(seen).toEqual(["admit T1:C9", "turn T1:C9", "notice T1:C9"]);
    await stop();
  });

  it("a notice item posts the restart note to the channel", async () => {
    const { rt, calls } = runtime();
    const stop = startWorker(rt);
    await t.pool.query("INSERT INTO conversation (id, agent_id, pool_id, channel) VALUES ('C1','bot','p1','slack')");
    await t.pool.query(`INSERT INTO work (id, kind, pool_id, ref_id, payload) VALUES ('n1','notice','p1','C1','{"conversation":"C1","agent":"bot","channel":"slack","notice":"restart"}')`);
    await until(async () => (await t.pool.query("SELECT state FROM work WHERE id='n1'")).rows[0].state === "done");
    expect(calls.notices[0]).toEqual({ agent: "bot", conversation: "C1", channel: "slack", text: RESTART_NOTE });
    await stop();
  });
});

describe("the trace of a turn", () => {
  it("shows in the runs as kind turn, with its agent, its events in order, and its usage", async () => {
    const usage = { inputTokens: 40, outputTokens: 9, cacheReadTokens: 3, cacheWriteTokens: 1, costUsd: 0.02 };
    const { rt } = runtime({
      runTurn: async (_input, session) => {
        session.rec.emit("prompt", { text: "the prompt", model: null });
        session.rec.emit("tool", { tool: "Read", input: { file_path: "a" }, output: "contents", isError: false });
        session.rec.emit("text", { text: "the answer" });
        session.rec.emit("done", { text: "the answer" });
        return { usage };
      },
    });
    const stop = startWorker(rt);
    await send({ text: "question" });
    await ready();
    await until(async () => (await turnState())?.state === "done");
    await stop();
    const app = { authorization: "Bearer app-token" };
    const list = await (await fetch(base + "/v1/runs", { headers: app })).json();
    expect(list.runs).toHaveLength(1);
    expect(list.runs[0]).toMatchObject({ kind: "turn", agent: "bot", state: "succeeded", tokens: { input: 40, output: 9 }, costUsd: 0.02 });
    const run = await (await fetch(base + "/v1/runs/" + list.runs[0].id, { headers: app })).json();
    expect(run.events.map((e: { kind: string }) => e.kind)).toEqual(["prompt", "tool", "text", "done"]);
    expect(run.events[1].body).toMatchObject({ tool: "Read", output: "contents" });
    expect((await (await fetch(base + "/v1/runs?agent=bot&kind=turn", { headers: app })).json()).runs).toHaveLength(1);
  });

  it("a channel's reply events and the trace's events share one seq, in order", async () => {
    const { rt } = runtime({
      runTurn: async (_input, session) => {
        session.rec.emit("text", { text: "thinking" });
        currentTurn().events!.emit("reply", { op: "send", id: "1", conversation: "C1", text: "hi" });
        session.rec.emit("done", { text: "hi" });
        currentTurn().events!.emit("reply", { op: "finalize", id: "1", conversation: "C1", text: "hi" });
      },
    });
    const stop = startWorker(rt);
    await send({ text: "question" });
    await ready();
    await until(async () => (await turnState())?.state === "done");
    await stop();
    const rows = (await t.pool.query("SELECT seq, kind FROM run_event ORDER BY seq")).rows;
    expect(rows).toEqual([{ seq: 1, kind: "text" }, { seq: 2, kind: "reply" }, { seq: 3, kind: "done" }, { seq: 4, kind: "reply" }]);
  });
});

describe("the runtime helpers", () => {
  it("a session key always gives the same Claude session id, in the shape of a UUID", () => {
    expect(sessionIdOf("C1#U1")).toBe(sessionIdOf("C1#U1"));
    expect(sessionIdOf("C1#U1")).not.toBe(sessionIdOf("C1#U1~1"));
    expect(sessionIdOf("C1#U1")).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("only roster rows with a config can take turns, and the row id is the agent name", () => {
    const cfg = configFromRoster([
      { id: "turns", config: { instructions: "x", config: { channel: "slack", displayName: "Bot" } } },
      { id: "jobs-only", config: { instructions: "y" } },
    ]);
    expect(cfg.agents.map((a) => a.name)).toEqual(["turns"]);
    expect(cfg.agents[0]).toMatchObject({ channel: "slack", displayName: "Bot" });
    expect(cfg.stream.edit_interval_ms).toBeGreaterThan(0); // defaults applied
  });
});
