// One pool must never be able to see, block, or change another pool's work through an id that the caller chooses:
// a workflow id of a Skill run, or the key of a conversation. Both routes take the pool from the worker token.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { makeTestDb, type TestDb } from "../db/testdb";
import { createApi, hashToken } from "./server";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 }); // these tests share one Postgres with the other test files and wait for real polls, so a busy machine needs room

let t: TestDb;
let srv: Server;
let base: string;
const A = { authorization: "Bearer worker-a", "content-type": "application/json" };
const B = { authorization: "Bearer worker-b", "content-type": "application/json" };

beforeAll(async () => {
  t = await makeTestDb("isolation");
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
  for (const tb of ["skill_run", "message", "turn", "work", "conversation", "agent", "pool"]) await t.pool.query(`DELETE FROM ${tb}`);
  await t.pool.query("INSERT INTO pool (id, name, token_hash) VALUES ('pa','A',$1), ('pb','B',$2)", [hashToken("worker-a"), hashToken("worker-b")]);
  await t.pool.query(`INSERT INTO agent (id, pool_id, config) VALUES ('botA','pa','{"instructions":"x"}'), ('botB','pb','{"instructions":"x"}')`);
});

const post = (path: string, body: unknown, headers: Record<string, string>) => fetch(base + path, { method: "POST", headers, body: JSON.stringify(body) });
const run = (agent: string) => ({ agent, skill: "drop-watch", itemKey: "k1", version: 1 });
const message = (agent: string, o: Record<string, unknown> = {}) => ({ agent, conversation: "C-shared-id", channel: "slack", user: "U1", text: "hello", ...o });

describe("a workflow id of a Skill run is the pool's own", () => {
  it("pool B starting a run with the id that pool A has open is not told it is already started, and gets its own run", async () => {
    expect((await post("/v1/skill-runs", { workflowId: "skill:x:1", run: run("botA") }, A)).status).toBe(202);
    const r = await post("/v1/skill-runs", { workflowId: "skill:x:1", run: run("botB") }, B);
    expect(r.status).toBe(202); // before the fix: 409, and pool B could block pool A's runs by choosing its ids
    expect((await t.pool.query("SELECT pool_id FROM work WHERE kind='skill_run' ORDER BY pool_id")).rows.map((x) => x.pool_id)).toEqual(["pa", "pb"]);
  });

  it("the same pool, the same id, while it is open: still already started", async () => {
    expect((await post("/v1/skill-runs", { workflowId: "skill:x:2", run: run("botA") }, A)).status).toBe(202);
    const again = await post("/v1/skill-runs", { workflowId: "skill:x:2", run: run("botA") }, A);
    expect(again.status).toBe(409);
    expect((await again.json()).error.code).toBe("already_started");
  });

  it("each pool is already-started only for its own open runs, also at once", async () => {
    const rs = await Promise.all([
      post("/v1/skill-runs", { workflowId: "skill:x:3", run: run("botA") }, A),
      post("/v1/skill-runs", { workflowId: "skill:x:3", run: run("botA") }, A),
      post("/v1/skill-runs", { workflowId: "skill:x:3", run: run("botB") }, B),
      post("/v1/skill-runs", { workflowId: "skill:x:3", run: run("botB") }, B),
    ]);
    expect(rs.map((r) => r.status).sort()).toEqual([202, 202, 409, 409]);
    expect((await t.pool.query("SELECT pool_id, count(*)::int n FROM work WHERE kind='skill_run' GROUP BY pool_id ORDER BY pool_id")).rows).toEqual([{ pool_id: "pa", n: 1 }, { pool_id: "pb", n: 1 }]);
  });
});

describe("a conversation key is the pool's own", () => {
  it("pool B naming a conversation that pool A owns is refused, and A's conversation, messages and queue are untouched", async () => {
    expect((await post("/v1/messages", message("botA", { text: "from A" }), A)).status).toBe(202);
    const before = (await t.pool.query("SELECT * FROM conversation WHERE id='C-shared-id'")).rows[0];
    const works = (await t.pool.query("SELECT count(*)::int n FROM work")).rows[0].n;

    const r = await post("/v1/messages", message("botB", { channel: "teams", text: "from B" }), B);
    expect(r.status).toBe(409);
    expect((await r.json()).error.code).toBe("conversation_id_taken");

    expect((await t.pool.query("SELECT * FROM conversation WHERE id='C-shared-id'")).rows[0]).toEqual(before); // still pool pa, agent botA, channel slack
    expect((await t.pool.query("SELECT text FROM message ORDER BY received_at")).rows.map((x) => x.text)).toEqual(["from A"]);
    expect((await t.pool.query("SELECT count(*)::int n FROM work")).rows[0].n).toBe(works);
  });

  it("a /stop or /new from another pool for that conversation does nothing to it", async () => {
    await post("/v1/messages", message("botA", { text: "from A" }), A);
    const r = await post("/v1/messages", message("botB", { text: "/stop" }), B);
    expect(r.status).toBe(409);
    expect((await t.pool.query("SELECT count(*)::int n FROM message WHERE conversation_id='C-shared-id'")).rows[0].n).toBe(1);
    expect((await t.pool.query("SELECT count(*)::int n FROM work WHERE kind='turn' AND state='queued'")).rows[0].n).toBe(1);
  });

  it("the owner can go on, and another pool can have a conversation of another key", async () => {
    expect((await post("/v1/messages", message("botA", { text: "one" }), A)).status).toBe(202);
    expect((await post("/v1/messages", message("botA", { text: "two" }), A)).status).toBe(202);
    expect((await post("/v1/messages", message("botB", { conversation: "C-b-own" }), B)).status).toBe(202);
    expect((await t.pool.query("SELECT id, pool_id FROM conversation ORDER BY id")).rows).toEqual([{ id: "C-b-own", pool_id: "pb" }, { id: "C-shared-id", pool_id: "pa" }]);
  });
});
