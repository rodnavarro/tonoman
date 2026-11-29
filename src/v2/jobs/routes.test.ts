import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import type { TurnEvent, TurnRunner } from "../../core/contracts";
import { makeTestDb, type TestDb } from "../db/testdb";
import { createApi, hashToken } from "../api/server";
import { ApiClient } from "../worker/client";
import { runWorkerLoop } from "../worker/loop";
import { makeHandler } from "../worker/main";
import { createJobRoutes, purgeOldJobs, buildPrompt } from "./routes";
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 }); // these tests share one Postgres with the other test files and wait for real polls, so a busy machine needs room

let t: TestDb;
let srv: Server;
let base: string;
const APP = "app-token";
const WORKER = "worker-token";
const H = { authorization: `Bearer ${APP}`, "content-type": "application/json" };
const schema = { type: "object", properties: { category: { type: "string" } }, required: ["category"] };
const req = (o: Record<string, unknown> = {}) => ({ agent: "cat", input: { line: "RENT 1200" }, resultSchema: schema, idempotencyKey: "k1", ...o });

beforeAll(async () => {
  t = await makeTestDb("jobs");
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
  for (const tb of ["run_event", "job", "work", "worker", "agent", "pool"]) await t.pool.query(`DELETE FROM ${tb}`);
  await t.pool.query("INSERT INTO pool (id, name, token_hash, app_token_hash) VALUES ('p1','one',$1,$2), ('p2','two',$3,$4)", [hashToken(WORKER), hashToken(APP), hashToken("w2"), hashToken("a2")]);
  await t.pool.query(`INSERT INTO agent (id, pool_id, config) VALUES ('cat','p1','{"instructions":"Sort the bank line.","model":"m1","tools":false}'), ('other','p2','{"instructions":"x"}')`);
});

const post = (path: string, body: unknown, headers: Record<string, string> = H) => fetch(base + path, { method: "POST", headers, body: JSON.stringify(body) });
const get = (path: string, headers: Record<string, string> = H) => fetch(base + path, { headers });

/** A worker with a fake harness that answers `answer`. */
function startWorker(answer: (prompt: string, signal?: AbortSignal) => Promise<string>) {
  const runner: TurnRunner = {
    run: async function* (r, signal) {
      const text = await answer(r.prompt, signal);
      yield { kind: "done", final: text, usage: { inputTokens: 10, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.002 } } as TurnEvent;
    },
  };
  const ac = new AbortController();
  const done = runWorkerLoop(
    { client: new ApiClient(base, WORKER), slots: 2, version: "t", pollWaitSeconds: 1, handler: makeHandler({ inference: "subscription", apiUrl: base, makeRunner: () => runner }) },
    ac.signal,
  );
  return { stop: async () => { ac.abort(); await done; } };
}

describe("POST /v1/jobs", () => {
  it("makes a job and answers 202 with its id", async () => {
    const r = await post("/v1/jobs", req());
    expect(r.status).toBe(202);
    expect(await r.json()).toMatchObject({ state: "queued", id: expect.any(String), createdAt: expect.any(String) });
  });

  it("refuses the worker token, no token and another pool's agent", async () => {
    expect((await post("/v1/jobs", req(), { ...H, authorization: `Bearer ${WORKER}` })).status).toBe(401);
    expect((await post("/v1/jobs", req(), { "content-type": "application/json" })).status).toBe(401);
    expect((await post("/v1/jobs", req({ agent: "other" }))).status).toBe(404);
    const r = await post("/v1/jobs", req({ agent: "nope" }));
    expect((await r.json()).error.code).toBe("unknown_agent");
  });

  it("answers 400 for a bad request or a schema that is not valid", async () => {
    expect((await post("/v1/jobs", { ...req(), idempotencyKey: "" })).status).toBe(400);
    expect((await post("/v1/jobs", { ...req(), idempotencyKey: "x".repeat(201) })).status).toBe(400);
    expect((await post("/v1/jobs", { agent: "cat", idempotencyKey: "z", resultSchema: schema })).status).toBe(400);
    expect((await post("/v1/jobs", req({ resultSchema: { type: "nonsense" } }))).status).toBe(400);
    expect((await post("/v1/jobs", req({ timeoutSeconds: 901 }))).status).toBe(400);
  });

  it("answers 413 for a request that is too large", async () => {
    expect((await post("/v1/jobs", req({ input: { x: "a".repeat(257 * 1024) } }))).status).toBe(413);
    expect((await post("/v1/jobs", req({ instructions: "a".repeat(17 * 1024) }))).status).toBe(413);
  });

  it("the same key and request gives the same job, once; another request answers 409", async () => {
    const a = await (await post("/v1/jobs", req())).json();
    const again = await post("/v1/jobs", req());
    expect(again.status).toBe(200);
    expect((await again.json()).id).toBe(a.id);
    expect((await t.pool.query("SELECT count(*)::int n FROM work")).rows[0].n).toBe(1);
    const other = await post("/v1/jobs", req({ input: { line: "different" } }));
    expect(other.status).toBe(409);
    expect((await other.json()).error.code).toBe("idempotency_conflict");
  });

  it("two requests with one key at once make one job", async () => {
    const rs = await Promise.all(Array.from({ length: 5 }, () => post("/v1/jobs", req({ idempotencyKey: "race" }))));
    expect(rs.map((r) => r.status).sort()).toEqual([200, 200, 200, 200, 202]);
    expect((await t.pool.query("SELECT count(*)::int n FROM work")).rows[0].n).toBe(1);
  });

  it("the work item carries the agent's instructions, the request's, the input and the schema", async () => {
    await post("/v1/jobs", req({ instructions: "Use US categories." }));
    const p = (await t.pool.query("SELECT payload FROM work")).rows[0].payload;
    expect(p.prompt).toContain("Sort the bank line.");
    expect(p.prompt).toContain("Use US categories.");
    expect(p.prompt).toContain("RENT 1200");
    expect(p).toMatchObject({ model: "m1", timeoutSeconds: 300, resultSchema: schema });
    expect(p.prompt.indexOf("Sort the bank line.")).toBeLessThan(p.prompt.indexOf("Use US categories."));
  });
});

describe("GET /v1/jobs/:id", () => {
  it("answers 404 for a job of another pool", async () => {
    const { id } = await (await post("/v1/jobs", req())).json();
    expect((await get(`/v1/jobs/${id}`, { authorization: "Bearer a2" })).status).toBe(404);
    expect((await get(`/v1/jobs/nope`)).status).toBe(404);
  });

  it("waits for the job to end, then gives the result, usage and trace id", async () => {
    const w = startWorker(async () => '{"category":"rent"}');
    const { id } = await (await post("/v1/jobs", req())).json();
    const r = await (await get(`/v1/jobs/${id}?wait=10`)).json();
    expect(r).toMatchObject({ id, agent: "cat", state: "succeeded", result: { category: "rent" }, attempts: 1, traceId: expect.any(String), usage: { inputTokens: 10, outputTokens: 4, costUsd: 0.002 } });
    expect(r.startedAt).toBeTruthy();
    expect(r.endedAt).toBeTruthy();
    expect(r.error).toBeUndefined();
    await w.stop();
  });

  it("returns at the end of `wait` with the job still queued", async () => {
    const { id } = await (await post("/v1/jobs", req())).json();
    const t0 = Date.now();
    const r = await (await get(`/v1/jobs/${id}?wait=1`)).json();
    expect(r.state).toBe("queued");
    expect(Date.now() - t0).toBeGreaterThanOrEqual(900);
  });

  it("an answer that does not match the schema fails the job with schema_mismatch, and it runs once", async () => {
    let runs = 0;
    const w = startWorker(async () => { runs++; return '{"category":5}'; });
    const { id } = await (await post("/v1/jobs", req())).json();
    const r = await (await get(`/v1/jobs/${id}?wait=10`)).json();
    expect(r).toMatchObject({ state: "failed", error: { code: "schema_mismatch" } });
    expect(r.error.message).toContain("/category");
    expect(r.result).toBeUndefined();
    await w.stop();
    expect(runs).toBe(1);
  });

  it("text that is not JSON fails with schema_mismatch", async () => {
    const w = startWorker(async () => "Sorry, I cannot.");
    const { id } = await (await post("/v1/jobs", req())).json();
    expect((await (await get(`/v1/jobs/${id}?wait=10`)).json()).error.code).toBe("schema_mismatch");
    await w.stop();
  });

  it("a job whose worker was lost 3 times fails with worker_lost", async () => {
    const { id } = await (await post("/v1/jobs", req())).json();
    const workId = (await t.pool.query("SELECT work_id FROM job WHERE id=$1", [id])).rows[0].work_id;
    const { claimWork } = await import("../queue/work");
    for (let i = 0; i < 3; i++) {
      await claimWork(t.pool, { poolId: "p1", workerId: `w${i}` });
      await t.pool.query("UPDATE work SET lease_until = now() - interval '1 second' WHERE id=$1", [workId]);
    }
    await claimWork(t.pool, { poolId: "p1", workerId: "w9" });
    expect(await (await get(`/v1/jobs/${id}`)).json()).toMatchObject({ state: "failed", attempts: 3, error: { code: "worker_lost" } });
  });
});

describe("POST /v1/jobs/:id/cancel", () => {
  it("cancels a queued job", async () => {
    const { id } = await (await post("/v1/jobs", req())).json();
    const r = await (await post(`/v1/jobs/${id}/cancel`, {})).json();
    expect(r).toMatchObject({ state: "cancelled", error: { code: "cancelled" } });
  });

  it("stops a running job through its worker", async () => {
    const started = { v: false };
    const w = startWorker((_p, signal) => new Promise((_res, rej) => { started.v = true; signal?.addEventListener("abort", () => rej(new Error("stopped")), { once: true }); }));
    const { id } = await (await post("/v1/jobs", req())).json();
    while (!started.v) await new Promise((r) => setTimeout(r, 50));
    await post(`/v1/jobs/${id}/cancel`, {});
    const r = await (await get(`/v1/jobs/${id}?wait=10`)).json();
    expect(r.state).toBe("cancelled");
    await w.stop();
  });
});

describe("retention and prompt", () => {
  it("purges ended jobs older than 7 days and keeps the rest", async () => {
    const a = await (await post("/v1/jobs", req({ idempotencyKey: "old" }))).json();
    const b = await (await post("/v1/jobs", req({ idempotencyKey: "new" }))).json();
    await post(`/v1/jobs/${a.id}/cancel`, {});
    await post(`/v1/jobs/${b.id}/cancel`, {});
    await t.pool.query("UPDATE work SET ended_at = now() - interval '8 days' WHERE id = (SELECT work_id FROM job WHERE id=$1)", [a.id]);
    expect(await purgeOldJobs(t.pool)).toBe(1);
    expect((await get(`/v1/jobs/${a.id}`)).status).toBe(404);
    expect((await get(`/v1/jobs/${b.id}`)).status).toBe(200);
  });

  it("the prompt asks for JSON only", () => {
    expect(buildPrompt({ agentInstructions: "A", input: 1, resultSchema: {} })).toMatch(/only that JSON/);
  });
});
