// A turn that is handed to a worker carries a turn token (docs/v2/contract.md, "The turn token"). Nothing is stored for it.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { makeTestDb, type TestDb } from "../db/testdb";
import { createApi, hashToken } from "./server";
import { createJobRoutes } from "../jobs/routes";
import { verifyTurnToken, TURN_TIMEOUT_SECONDS, TURN_TOKEN_GRACE_SECONDS } from "../turntoken";
import { enqueueWork } from "../queue/work";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const KEY = "turn-key-for-tests-0123456789abcdef";
let t: TestDb;
let srv: Server;
let base: string;
let noKey: Server;
let noKeyBase: string;
const W = { authorization: "Bearer worker-token", "content-type": "application/json" };

const listen = async (s: Server) => {
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
};
beforeAll(async () => {
  t = await makeTestDb("turntoken");
  srv = createApi({ db: t.pool, turnKey: KEY, cloudApiUrl: "https://cloud.example.test", extraRoutes: [createJobRoutes(t.pool)] });
  noKey = createApi({ db: t.pool, extraRoutes: [createJobRoutes(t.pool)] });
  base = await listen(srv);
  noKeyBase = await listen(noKey);
});
afterAll(async () => {
  for (const s of [srv, noKey]) (s.closeAllConnections(), s.close());
  await t.drop();
});
beforeEach(async () => {
  for (const tb of ["run_event", "message", "turn", "work", "conversation", "worker", "agent", "pool"]) await t.pool.query(`DELETE FROM ${tb}`);
  await t.pool.query("INSERT INTO pool (id, name, token_hash, app_token_hash) VALUES ('p1','one',$1,$2)", [hashToken("worker-token"), hashToken("app-token")]);
  await t.pool.query(`INSERT INTO agent (id, pool_id, config) VALUES ('bot','p1','{"instructions":"x"}')`);
});

async function claim(b: string): Promise<{ id: string; kind: string; payload: Record<string, unknown> }> {
  const { workerId } = await (await fetch(b + "/v1/workers/hello", { method: "POST", headers: W, body: JSON.stringify({ version: "t", slots: 1 }) })).json();
  const r = await fetch(b + "/v1/work?wait=2", { headers: { ...W, "x-worker-id": workerId } });
  expect(r.status).toBe(200);
  return r.json();
}
const message = async (b: string, over: Record<string, unknown> = {}) => {
  const r = await fetch(b + "/v1/messages", { method: "POST", headers: W, body: JSON.stringify({ agent: "bot", conversation: "C1", channel: "slack", user: "U1", text: "hi", ...over }) });
  expect(r.status).toBe(202);
  await t.pool.query("UPDATE conversation SET ready_at = now() - interval '1 second'");
};

describe("a turn that is claimed", () => {
  it("carries a token for this turn, this agent and this person, and the address of Cloud's API", async () => {
    await message(base);
    const w = await claim(base);
    expect(w.kind).toBe("turn");
    const c = verifyTurnToken(KEY, String(w.payload.turnToken));
    expect(c).toMatchObject({ v: 1, pool: "p1", agent: "bot", user: "U1", turn: w.id });
    expect(c!.exp - c!.iat).toBe(TURN_TIMEOUT_SECONDS + TURN_TOKEN_GRACE_SECONDS);
    expect(w.payload.cloudApiUrl).toBe("https://cloud.example.test");
  });

  it("is bound to its own work item: the token of one turn does not name another", async () => {
    await message(base);
    const a = await claim(base);
    await t.pool.query("UPDATE work SET state = 'done' WHERE id = $1", [a.id]);
    await t.pool.query("UPDATE conversation SET open_turn_id = NULL");
    await message(base, { text: "again" });
    const b = await claim(base);
    expect(b.id).not.toBe(a.id);
    const ca = verifyTurnToken(KEY, String(a.payload.turnToken))!;
    const cb = verifyTurnToken(KEY, String(b.payload.turnToken))!;
    expect([ca.turn, cb.turn]).toEqual([a.id, b.id]);
    expect(String(a.payload.turnToken)).not.toBe(String(b.payload.turnToken));
  });

  it("a retry of the same turn after a worker is lost gets a new token, for the same work item", async () => {
    await message(base);
    const a = await claim(base);
    await t.pool.query("UPDATE work SET lease_until = now() - interval '1 second' WHERE id = $1", [a.id]);
    const b = await claim(base);
    expect(b.id).toBe(a.id);
    expect(verifyTurnToken(KEY, String(b.payload.turnToken))!.turn).toBe(a.id);
  });

  it("is stored nowhere: not in the work row, the turn row, an event or the message", async () => {
    await message(base);
    const w = await claim(base);
    const token = String(w.payload.turnToken);
    for (const tb of ["work", "turn", "message", "run_event", "conversation"]) expect(JSON.stringify((await t.pool.query(`SELECT * FROM ${tb}`)).rows), tb).not.toContain(token);
  });

  it("has no token when the runtime has no turn key", async () => {
    await message(noKeyBase);
    const w = await claim(noKeyBase);
    expect(w.payload.turnToken).toBeUndefined();
    expect(w.payload.cloudApiUrl).toBeUndefined();
  });

  it("has no token when it has no person to act for (a turn the system started)", async () => {
    await message(base, { user: undefined, fromSystem: true });
    const w = await claim(base);
    expect(w.kind).toBe("turn");
    expect(w.payload.turnToken).toBeUndefined();
  });
});

describe("other work items", () => {
  it("a job has no turn token", async () => {
    await enqueueWork(t.pool, { kind: "job", poolId: "p1", payload: { agent: "bot" } });
    const w = await claim(base);
    expect(w.kind).toBe("job");
    expect(w.payload.turnToken).toBeUndefined();
  });
});
