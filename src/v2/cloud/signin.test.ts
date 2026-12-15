// A sign-in from the Hub's page, on the runtime's side of Hop 2 (second-brain#626): start and code meet (the same worker, the same flow, agent and person), the code is
// never in a database, and the answer goes to Cloud once.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { makeTestDb, type TestDb } from "../db/testdb";
import { hashToken } from "../api/server";
import { claimWork, finishWork } from "../queue/work";
import { applyItem } from "./link";
import { SignInCodes, applySignInRequest, pushSignInAnswers } from "./signin";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });
let t: TestDb;
beforeAll(async () => { t = await makeTestDb("signin"); });
afterAll(async () => { await t.drop(); });
beforeEach(async () => {
  for (const tb of ["run_event", "work", "worker", "agent", "pool"]) await t.pool.query(`DELETE FROM ${tb}`);
  await t.pool.query("INSERT INTO pool (id, name, token_hash) VALUES ('p1','one',$1), ('p2','two',$2)", [hashToken("w1"), hashToken("w2")]);
  await t.pool.query("INSERT INTO agent (id, pool_id, source, config) VALUES ('g-a','p1','cloud','{}'), ('g-b','p1','cloud','{}'), ('g-x','p2','cloud','{}')");
});

const CODE = "code-SECRET-0123456789";
const item = (op: string, o: Record<string, unknown> = {}, agentId: string | null = "g-a") => ({ id: `i-${op}-${Math.random()}`, kind: "signin_request", agentId, payload: { requestId: `r-${op}-${Math.random().toString(36).slice(2)}`, flowId: "flow-1", op, speaker: "acc-1", ...o } });
function run() {
  const answers: { id: string; a: Record<string, unknown> }[] = [];
  const codes = new SignInCodes();
  const go = (i: ReturnType<typeof item>, pool = "p1") => applySignInRequest(t.pool, pool, i as never, async (id, a) => void answers.push({ id, a: a as never }), codes);
  return { answers, codes, go };
}
/** Start a flow and have `worker` run auth_start, answering ok. */
async function started(go: ReturnType<typeof run>["go"], worker: string, o: Record<string, unknown> = {}) {
  await go(item("start", o));
  const c = await claimWork(t.pool, { poolId: "p1", workerId: worker, kinds: ["auth_start"] });
  expect(c?.kind).toBe("auth_start");
  await finishWork(t.pool, c!.id, worker, { state: "done", result: { ok: true, url: "https://claude.ai/oauth/x" } });
  return c!;
}
/** Everything the runtime's database holds, as text: the code must be in none of it. */
const everything = async () => JSON.stringify((await t.pool.query("SELECT w.*, (SELECT coalesce(json_agg(e), '[]') FROM run_event e WHERE e.work_id = w.id) AS ev FROM work w")).rows);

describe("start", () => {
  it("makes an auth_start work item for the pool's own agent, and the same request again makes no second one", async () => {
    const { go, answers } = run();
    const i = item("start");
    expect(await go(i)).toBe(true);
    expect(await go(i)).toBe(true);
    const w = (await t.pool.query("SELECT kind, payload FROM work")).rows;
    expect(w).toHaveLength(1);
    expect(w[0]).toMatchObject({ kind: "auth_start", payload: { agent: "g-a", flowId: "flow-1", speaker: "acc-1" } });
    expect(answers).toHaveLength(0);
  });
  it("an agent of another pool, an incomplete request and a payload that names another agent are answered in words, and nothing is queued", async () => {
    const { go, answers } = run();
    await go(item("start", {}, "g-x"));
    await go(item("start", { flowId: "" }));
    await go(item("start", { agent: "g-b" }, "g-a"));
    await go(item("zap"));
    expect(answers).toHaveLength(4);
    for (const a of answers) expect(a.a).toMatchObject({ ok: false, reason: expect.any(String) });
    expect((await t.pool.query("SELECT count(*)::int n FROM work")).rows[0].n).toBe(0);
  });
});

describe("code", () => {
  it("is refused at once, in words, when no sign-in was started for this flow, this agent and this person", async () => {
    const { go, answers, codes } = run();
    await go(item("code", { code: CODE }));
    expect(answers[0]!.a).toMatchObject({ ok: false, reason: expect.stringMatching(/start again/) });
    await started(go, "w1", { user: "U1" });
    answers.length = 0;
    await go(item("code", { code: CODE, user: "U2" })); // another person
    await go(item("code", { code: CODE })); // no person, where the start had one
    await go(item("code", { code: CODE, flowId: "flow-2", user: "U1" })); // another flow
    await go(item("code", { code: CODE, user: "U1" }, "g-b")); // another agent
    expect(answers).toHaveLength(4);
    for (const a of answers) expect(a.a).toMatchObject({ ok: false });
    expect((await t.pool.query("SELECT count(*)::int n FROM work WHERE kind = 'auth_code'")).rows[0].n).toBe(0);
    expect(codes.size).toBe(0);
  });

  it("goes to the worker that ran the start, with two workers: the other one gets nothing, the right one gets the item", async () => {
    const { go, codes } = run();
    await started(go, "worker-1");
    await go(item("code", { code: CODE }));
    const row = (await t.pool.query("SELECT payload FROM work WHERE kind = 'auth_code'")).rows[0];
    expect(row.payload.pinWorker).toBe("worker-1");
    expect(await claimWork(t.pool, { poolId: "p1", workerId: "worker-2" })).toBeNull();
    const mine = await claimWork(t.pool, { poolId: "p1", workerId: "worker-1" });
    expect(mine?.kind).toBe("auth_code");
    expect(codes.get(mine!.id)).toBe(CODE);
  });

  it("if the worker that holds the login is gone, another one takes the item after 30 seconds (and finds no pending login)", async () => {
    const { go } = run();
    await started(go, "worker-1");
    await go(item("code", { code: CODE }));
    await t.pool.query("UPDATE work SET created_at = now() - interval '31 seconds' WHERE kind = 'auth_code'");
    expect((await claimWork(t.pool, { poolId: "p1", workerId: "worker-2" }))?.kind).toBe("auth_code");
  });

  it("the code is in no row of the database, in no event, whatever the state of the item", async () => {
    const { go } = run();
    const c = await started(go, "worker-1");
    await go(item("code", { code: CODE }));
    expect(await everything()).not.toContain(CODE);
    const claimed = await claimWork(t.pool, { poolId: "p1", workerId: "worker-1" });
    await finishWork(t.pool, claimed!.id, "worker-1", { state: "done", result: { ok: true } });
    expect(await everything()).not.toContain(CODE);
    expect(c.id).toBeTruthy();
  });

  it("a code that is too long, or empty, is refused", async () => {
    const { go, answers } = run();
    await started(go, "w1");
    await go(item("code", { code: "x".repeat(5000) }));
    await go(item("code", { code: "  " }));
    expect(answers.filter((a) => a.a.ok === false)).toHaveLength(2);
  });
});

describe("answers go to Cloud once", () => {
  it("the result of a finished step is sent with its flow, once; a failed step is answered in words; the code is forgotten", async () => {
    const { go, codes } = run();
    await started(go, "worker-1");
    await go(item("code", { code: CODE }));
    const sent: { id: string; a: Record<string, unknown> }[] = [];
    const client = { signIn: async (id: string, a: unknown) => void sent.push({ id, a: a as never }) };
    expect(await pushSignInAnswers(t.pool, "p1", client, codes)).toBe(1); // the start's answer
    expect(sent[0]!.a).toMatchObject({ ok: true, url: "https://claude.ai/oauth/x", flowId: "flow-1" });
    expect(await pushSignInAnswers(t.pool, "p1", client, codes)).toBe(0);
    const c = await claimWork(t.pool, { poolId: "p1", workerId: "worker-1" });
    expect(codes.get(c!.id)).toBe(CODE);
    await finishWork(t.pool, c!.id, "worker-1", { state: "failed", error: "harness_error: boom" });
    expect(await pushSignInAnswers(t.pool, "p1", client, codes)).toBe(1);
    expect(sent[1]!.a).toMatchObject({ ok: false, reason: expect.any(String), flowId: "flow-1" });
    expect(JSON.stringify(sent)).not.toContain(CODE);
    expect(codes.get(c!.id)).toBeUndefined();
    expect(await pushSignInAnswers(t.pool, "p1", client, codes)).toBe(0);
  });
});

describe("through applyItem (the link's own entry)", () => {
  it("a signin_request is stored and acknowledged, and its refusals are answered through the callback", async () => {
    const answers: unknown[] = [];
    const ok = await applyItem(t.pool, "p1", item("start") as never, async () => undefined, undefined, async (_id, a) => void answers.push(a));
    expect(ok).toBe(true);
    expect((await t.pool.query("SELECT kind FROM work")).rows).toEqual([{ kind: "auth_start" }]);
    await applyItem(t.pool, "p1", item("code", { code: CODE }) as never, async () => undefined, undefined, async (_id, a) => void answers.push(a));
    expect(answers[0]).toMatchObject({ ok: false });
  });
});
