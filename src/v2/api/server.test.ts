import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { makeTestDb, type TestDb } from "../db/testdb";
import { enqueueWork } from "../queue/work";
import { enqueueMessage } from "../queue/conversation";
import { createApi, hashToken } from "./server";
import { verifyToken } from "../gateway/gateway";

let t: TestDb;
let srv: Server;
let base: string;
const TOKEN = "worker-token-1";
const H = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };

beforeAll(async () => {
  t = await makeTestDb("api");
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
  for (const tb of ["run_event", "message", "turn", "work", "conversation", "worker", "agent", "pool"]) await t.pool.query(`DELETE FROM ${tb}`);
  await t.pool.query("INSERT INTO pool (id, name, token_hash) VALUES ('p1','one',$1), ('p2','two',$2)", [hashToken(TOKEN), hashToken("other")]);
});

const post = (path: string, body: unknown, headers: Record<string, string> = H) =>
  fetch(base + path, { method: "POST", headers, body: JSON.stringify(body) });

describe("api", () => {
  it("answers /healthz without a token and checks the database", async () => {
    const r = await fetch(base + "/healthz");
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ ok: true });
  });

  it("refuses a call with no token or a wrong token", async () => {
    expect((await fetch(base + "/v1/work")).status).toBe(401);
    expect((await post("/v1/workers/hello", {}, { authorization: "Bearer nope" })).status).toBe(401);
  });

  it("hello registers the worker in the pool of its token", async () => {
    const r = await post("/v1/workers/hello", { version: "1.2.3", slots: 2 });
    expect(r.status).toBe(200);
    const { workerId } = await r.json();
    const row = (await t.pool.query("SELECT * FROM worker WHERE id=$1", [workerId])).rows[0];
    expect(row).toMatchObject({ pool_id: "p1", slots: 2, version: "1.2.3" });
  });

  it("work: 204 when empty, then 200 with the item, only of its own pool", async () => {
    const { workerId } = await (await post("/v1/workers/hello", { version: "x", slots: 1 })).json();
    expect((await fetch(base + "/v1/work?wait=0", { headers: { ...H, "x-worker-id": workerId } })).status).toBe(204);
    await enqueueWork(t.pool, { kind: "job", poolId: "p2", payload: { a: 0 } });
    const id = await enqueueWork(t.pool, { kind: "job", poolId: "p1", payload: { a: 1 } });
    const r = await fetch(base + "/v1/work?wait=0", { headers: { ...H, "x-worker-id": workerId } });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ id, kind: "job", attempt: 1, payload: { a: 1 } });
  });

  it("long-poll returns as soon as work arrives", async () => {
    const { workerId } = await (await post("/v1/workers/hello", { version: "x", slots: 1 })).json();
    const started = Date.now();
    const p = fetch(base + "/v1/work?wait=10", { headers: { ...H, "x-worker-id": workerId } });
    setTimeout(() => void enqueueWork(t.pool, { kind: "job", poolId: "p1", payload: {} }), 300);
    const r = await p;
    expect(r.status).toBe(200);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("heartbeat, events and result follow the lease", async () => {
    const { workerId } = await (await post("/v1/workers/hello", { version: "x", slots: 1 })).json();
    const wh = { ...H, "x-worker-id": workerId };
    const id = await enqueueWork(t.pool, { kind: "job", poolId: "p1", payload: {} });
    await fetch(base + "/v1/work?wait=0", { headers: wh });
    expect(await (await post(`/v1/work/${id}/heartbeat`, {}, wh)).json()).toEqual({ cancel: false });
    const ev = [{ seq: 1, kind: "text", body: { t: "a" } }, { seq: 2, kind: "usage", body: { in: 3 } }];
    expect(await (await post(`/v1/work/${id}/events`, ev, wh)).json()).toEqual({ cancel: false });
    await post(`/v1/work/${id}/events`, ev, wh); // a retry changes nothing
    expect((await t.pool.query("SELECT count(*)::int n FROM run_event WHERE work_id=$1", [id])).rows[0].n).toBe(2);
    expect((await post(`/v1/work/${id}/result`, { state: "done", result: { ok: true } }, wh)).status).toBe(200);
    expect((await t.pool.query("SELECT state FROM work WHERE id=$1", [id])).rows[0].state).toBe("done");
  });

  it("events without a seq are numbered from 1000000, after the trace's", async () => {
    const { workerId } = await (await post("/v1/workers/hello", { version: "x", slots: 1 })).json();
    const wh = { ...H, "x-worker-id": workerId };
    const id = await enqueueWork(t.pool, { kind: "job", poolId: "p1", payload: {} });
    await fetch(base + "/v1/work?wait=0", { headers: wh });
    await post(`/v1/work/${id}/events`, [{ seq: 1, kind: "text", body: {} }], wh);
    await post(`/v1/work/${id}/events`, [{ kind: "reply", body: { op: "send" } }, { kind: "reply", body: { op: "update" } }], wh);
    expect((await t.pool.query("SELECT seq, kind FROM run_event WHERE work_id=$1 ORDER BY seq", [id])).rows).toEqual([
      { seq: 1, kind: "text" }, { seq: 1000000, kind: "reply" }, { seq: 1000001, kind: "reply" },
    ]);
  });

  it("another worker cannot touch the item", async () => {
    const a = (await (await post("/v1/workers/hello", { version: "x", slots: 1 })).json()).workerId;
    const b = (await (await post("/v1/workers/hello", { version: "x", slots: 1 })).json()).workerId;
    const id = await enqueueWork(t.pool, { kind: "job", poolId: "p1", payload: {} });
    await fetch(base + "/v1/work?wait=0", { headers: { ...H, "x-worker-id": a } });
    expect((await post(`/v1/work/${id}/heartbeat`, {}, { ...H, "x-worker-id": b })).status).toBe(409);
    expect((await post(`/v1/work/${id}/result`, { state: "done" }, { ...H, "x-worker-id": b })).status).toBe(409);
  });

  it("roster answers the pool's agents and 304 when not changed", async () => {
    await t.pool.query("INSERT INTO agent (id, pool_id, config, config_version) VALUES ('a1','p1','{\"x\":1}',3), ('a2','p2','{}',9)");
    const r = await fetch(base + "/v1/roster", { headers: H });
    const body = await r.json();
    expect(body.version).toBe(3);
    expect(body.agents).toEqual([{ id: "a1", config: { x: 1 } }]);
    expect((await fetch(base + "/v1/roster?since=3", { headers: H })).status).toBe(304);
  });

  it("puts a gateway token in the payload of a claimed item when it has a secret", async () => {
    const srv2 = createApi({ db: t.pool, gatewaySecret: "s3" });
    await new Promise<void>((r) => srv2.listen(0, "127.0.0.1", r));
    const b2 = `http://127.0.0.1:${(srv2.address() as AddressInfo).port}`;
    const { workerId } = await (await fetch(b2 + "/v1/workers/hello", { method: "POST", headers: H, body: "{}" })).json();
    const id = await enqueueWork(t.pool, { kind: "job", poolId: "p1", payload: { a: 1 } });
    const w = await (await fetch(b2 + "/v1/work?wait=0", { headers: { ...H, "x-worker-id": workerId } })).json();
    expect(w.payload).toMatchObject({ a: 1 });
    expect(verifyToken("s3", w.payload.gatewayToken)).toBe(id);
    srv2.closeAllConnections();
    srv2.close();
  });

  it("a turn goes through the api: claim builds the payload, steer shows on the heartbeat, result ends the turn", async () => {
    const { workerId } = await (await post("/v1/workers/hello", { version: "x", slots: 1 })).json();
    const wh = { ...H, "x-worker-id": workerId };
    const m = { conversationId: "C1", agentId: "bot", poolId: "p1", channel: "slack", userId: "U1" };
    await enqueueMessage(t.pool, { ...m, text: "hi" });
    await t.pool.query("UPDATE conversation SET ready_at = now() - interval '1 second'");
    const w = await (await fetch(base + "/v1/work?wait=0", { headers: wh })).json();
    expect(w).toMatchObject({ kind: "turn", payload: { text: "hi", user: "U1", sessionKey: "C1#U1", resume: false } });
    await enqueueMessage(t.pool, { ...m, text: "no, wait" });
    expect(await (await post(`/v1/work/${w.id}/heartbeat`, {}, wh)).json()).toEqual({ cancel: true });
    expect((await post(`/v1/work/${w.id}/result`, { state: "cancelled", partial: "I was" }, wh)).status).toBe(200);
    expect((await t.pool.query("SELECT state, partial, error FROM turn WHERE id=$1", [w.id])).rows[0]).toEqual({ state: "cancelled", partial: "I was", error: "steered" });
  });
});
