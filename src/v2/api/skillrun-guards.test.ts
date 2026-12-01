// The guards of `POST /v1/skill-runs` over HTTP, with the real runtime-api and a real Postgres (queue/skillruns.test.ts has the rules; this has the answers a worker gets).
// The runaway they stop: a per-person poll started the others again, 1,576 items in under a minute.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { makeTestDb, type TestDb } from "../db/testdb";
import { createApi, hashToken } from "./server";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

let t: TestDb;
let srv: Server;
let base: string;
const W = { authorization: "Bearer worker-token", "content-type": "application/json" };

beforeAll(async () => {
  t = await makeTestDb("skillrunguards");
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
  for (const tb of ["skill_run", "work", "agent", "pool"]) await t.pool.query(`DELETE FROM ${tb}`);
  await t.pool.query("INSERT INTO pool (id, name, token_hash) VALUES ('p1','one',$1)", [hashToken("worker-token")]);
  await t.pool.query(`INSERT INTO agent (id, pool_id, config, enabled) VALUES ('g-bot','p1','{"instructions":"x"}',true)`);
});

const start = (workflowId: string, run: Record<string, unknown>, parent?: string) => fetch(base + "/v1/skill-runs", { method: "POST", headers: W, body: JSON.stringify({ workflowId, run, ...(parent ? { parent } : {}) }) });
const itemOf = async (w: string) => (await t.pool.query("SELECT id FROM work WHERE payload->>'workflowId' = $1", [w])).rows[0].id as string;
const poll = (extra: Record<string, unknown> = {}) => ({ agent: "g-bot", skill: "plaud-poll", body: "plaud-poll", ...extra });

describe("POST /v1/skill-runs: the guards", () => {
  it("a chain of runs that each start another is stopped at depth 2 with a clear 422 (the runaway ends)", async () => {
    expect((await start("c0", poll())).status).toBe(202);
    expect((await start("c1", poll(), await itemOf("c0"))).status).toBe(202);
    expect((await start("c2", poll(), await itemOf("c1"))).status).toBe(202);
    const r = await start("c3", poll(), await itemOf("c2"));
    expect(r.status).toBe(422);
    expect((await r.json()).error.code).toBe("too_deep");
    expect((await t.pool.query("SELECT count(*)::int AS n FROM work")).rows[0].n).toBe(3);
  });
  it("a run with an idempotency key that was started before answers 409 (the tick that was retried starts nothing new)", async () => {
    const k = { idempotencyKey: "g-bot:plaud-poll:acct::2026-12-01T10:00" };
    expect((await start("a", poll(k))).status).toBe(202);
    expect((await start("b", poll(k))).status).toBe(409);
  });
  it("the 51st open run of one skill of one agent answers 429 and the rest of the system goes on", async () => {
    for (let i = 0; i < 50; i++) expect((await start("w" + i, poll())).status).toBe(202);
    const r = await start("over", poll());
    expect(r.status).toBe(429);
    expect((await r.json()).error.code).toBe("too_many");
    expect((await start("other", { ...poll(), skill: "meeting-recap", body: "run-skill" })).status).toBe(202);
  });
  it("a parent that is not a string, or not an item of this pool, is refused", async () => {
    const bad = await fetch(base + "/v1/skill-runs", { method: "POST", headers: W, body: JSON.stringify({ workflowId: "x", run: poll(), parent: 5 }) });
    expect(bad.status).toBe(400);
    const nope = await start("y", poll(), "no-such-item");
    expect(nope.status).toBe(422);
    expect((await nope.json()).error.code).toBe("bad_parent");
  });
});
