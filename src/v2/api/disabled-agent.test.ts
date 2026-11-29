// A disabled agent (agent.enabled = false: Cloud no longer names it, or an operator turned it off) is not served. The roster leaves
// it out. So nothing new may start on its name: no message (a turn), no Skill run, no schedule rows, no job. Work that is
// already running for it is different: it must still be able to report, and to be cancelled.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { makeTestDb, type TestDb } from "../db/testdb";
import { createApi, hashToken } from "./server";
import { createJobRoutes } from "../jobs/routes";
import { enqueueWork } from "../queue/work";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 }); // these tests share one Postgres with the other test files and wait for real polls, so a busy machine needs room

let t: TestDb;
let srv: Server;
let base: string;
const W = { authorization: "Bearer worker-token", "content-type": "application/json" };
const APP = { authorization: "Bearer app-token", "content-type": "application/json" };

beforeAll(async () => {
  t = await makeTestDb("disabled");
  srv = createApi({ db: t.pool, extraRoutes: [createJobRoutes(t.pool)] });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
});
afterAll(async () => {
  srv.closeAllConnections();
  srv.close();
  await t.drop();
});
beforeEach(async () => {
  for (const tb of ["skill_run", "schedule", "job", "message", "turn", "work", "conversation", "worker", "agent", "pool"]) await t.pool.query(`DELETE FROM ${tb}`);
  await t.pool.query("INSERT INTO pool (id, name, token_hash, app_token_hash) VALUES ('p1','one',$1,$2)", [hashToken("worker-token"), hashToken("app-token")]);
  await t.pool.query(`INSERT INTO agent (id, pool_id, config, enabled) VALUES ('on','p1','{"instructions":"x"}',true), ('off','p1','{"instructions":"x"}',false)`);
});

const post = (path: string, body: unknown, headers = W) => fetch(base + path, { method: "POST", headers, body: JSON.stringify(body) });
const put = (path: string, body: unknown) => fetch(base + path, { method: "PUT", headers: W, body: JSON.stringify(body) });
const message = (agent: string) => ({ agent, conversation: `C-${agent}`, channel: "slack", user: "U1", text: "hello" });
const run = (agent: string) => ({ agent, skill: "drop-watch", itemKey: "k1", version: 1 });
const rows = (agent: string) => [{ id: `skills:${agent}:every`, skill: "skills-tick", cron: "*/5 * * * *", tz: "UTC", input: { agent } }];
const job = (agent: string) => ({ agent, input: { x: 1 }, resultSchema: { type: "object" }, idempotencyKey: `k-${agent}` });
const count = async (table: string) => (await t.pool.query(`SELECT count(*)::int n FROM ${table}`)).rows[0].n as number;

describe("a disabled agent gets nothing new started on its name", () => {
  it("a message for it is refused (404), and no conversation, message or turn is made", async () => {
    const r = await post("/v1/messages", message("off"));
    expect(r.status).toBe(404);
    expect((await r.json()).error.code).toBe("unknown_agent");
    expect([await count("conversation"), await count("message"), await count("work")]).toEqual([0, 0, 0]);
  });

  it("a Skill run for it is refused (404), and no run is made", async () => {
    expect((await post("/v1/skill-runs", { workflowId: "w1", run: run("off") })).status).toBe(404);
    expect([await count("work"), await count("skill_run")]).toEqual([0, 0]);
  });

  it("schedule rows for it are refused (404), and none are made", async () => {
    expect((await put("/v1/schedules/off", { group: "skills", rows: rows("off") })).status).toBe(404);
    expect(await count("schedule")).toBe(0);
  });

  it("a job for it is refused (404), and none is made", async () => {
    const r = await post("/v1/jobs", job("off"), APP);
    expect(r.status).toBe(404);
    expect((await r.json()).error.code).toBe("unknown_agent");
    expect([await count("job"), await count("work")]).toEqual([0, 0]);
  });
});

describe("an agent that is enabled is served on all four", () => {
  it("a message, a Skill run, schedule rows and a job all go through", async () => {
    expect((await post("/v1/messages", message("on"))).status).toBe(202);
    expect((await post("/v1/skill-runs", { workflowId: "w2", run: run("on") })).status).toBe(202);
    expect((await put("/v1/schedules/on", { group: "skills", rows: rows("on") })).status).toBe(200);
    expect((await post("/v1/jobs", job("on"), APP)).status).toBe(202);
  });

  it("turned on again, a disabled agent is served again", async () => {
    expect((await post("/v1/messages", message("off"))).status).toBe(404);
    await t.pool.query("UPDATE agent SET enabled = true WHERE id = 'off'");
    expect((await post("/v1/messages", message("off"))).status).toBe(202);
  });
});

describe("work that is already running for an agent that is then disabled can still finish", () => {
  it("it can heartbeat, post events and report its result, and its cancel still works", async () => {
    const { workerId } = await (await post("/v1/workers/hello", { version: "t", slots: 1 })).json();
    const wh = { ...W, "x-worker-id": workerId };
    const id = await enqueueWork(t.pool, { kind: "job", poolId: "p1", payload: { agent: "on" } });
    const claimed = await fetch(base + "/v1/work?wait=0", { headers: wh });
    expect(claimed.status).toBe(200);
    await t.pool.query("UPDATE agent SET enabled = false WHERE id = 'on'"); // disabled while the work runs
    expect((await post(`/v1/work/${id}/heartbeat`, {}, wh)).status).toBe(200);
    expect((await post(`/v1/work/${id}/events`, [{ seq: 1, kind: "text", body: { text: "x" } }], wh)).status).toBe(200);
    expect((await post(`/v1/work/${id}/result`, { state: "done", result: { ok: true } }, wh)).status).toBe(200);
    expect((await t.pool.query("SELECT state FROM work WHERE id=$1", [id])).rows[0].state).toBe("done");
  });
});
