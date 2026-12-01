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
import { whoOfWork } from "../gateway/calls";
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

  it("the work item of a job names its agent, so the gateway counts the job's model calls for that agent and a budget can stop it (found on a stack: jobs were never limited)", async () => {
    const id = ((await (await post("/v1/jobs", req())).json()) as { id: string }).id;
    const workId = (await t.pool.query("SELECT work_id FROM job WHERE id = $1", [id])).rows[0].work_id as string;
    expect(await whoOfWork(t.pool)(workId)).toEqual({ agent: "cat", user: undefined });
    // the name is the job's agent, whatever the app sends in other fields
    const id2 = ((await (await post("/v1/jobs", req({ idempotencyKey: "k2", metadata: { agent: "other-agent" } }))).json()) as { id: string }).id;
    const w2 = (await t.pool.query("SELECT work_id FROM job WHERE id = $1", [id2])).rows[0].work_id as string;
    expect((await whoOfWork(t.pool)(w2)).agent).toBe("cat");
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
  it("purges ended jobs older than 90 days and keeps the rest", async () => {
    const a = await (await post("/v1/jobs", req({ idempotencyKey: "old" }))).json();
    const b = await (await post("/v1/jobs", req({ idempotencyKey: "new" }))).json();
    await post(`/v1/jobs/${a.id}/cancel`, {});
    await post(`/v1/jobs/${b.id}/cancel`, {});
    await t.pool.query("UPDATE work SET ended_at = now() - interval '91 days' WHERE id = (SELECT work_id FROM job WHERE id=$1)", [a.id]);
    expect(await purgeOldJobs(t.pool)).toBe(1);
    const gone = await get(`/v1/jobs/${a.id}`);
    expect(gone.status).toBe(404);
    expect((await gone.json()).error.code).toBe("unknown_or_expired");
    expect((await get(`/v1/jobs/${b.id}`)).status).toBe(200);
  });

  it("the prompt asks for JSON only", () => {
    expect(buildPrompt({ agentInstructions: "A", input: 1, resultSchema: {} })).toMatch(/only that JSON/);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------
// Andrion's three gaps: a list of jobs, retention in two steps (the result and the content go at 7 days, the metadata at 90), a link to the trace.
const mkJob = async (id: string, o: { pool?: string; state?: string; createdAt?: string; endedAt?: string | null; result?: unknown; payload?: unknown; metadata?: unknown } = {}) => {
  const state = o.state ?? "done";
  const ended = ["done", "failed", "cancelled"].includes(state);
  await t.pool.query("INSERT INTO work (id, kind, pool_id, state, ref_id, payload, result, created_at, ended_at, usage) VALUES ($1,'job',$2,$3,$4,$5,$6,$7,$8,$9)", [
    "w-" + id,
    o.pool ?? "p1",
    state,
    id,
    JSON.stringify(o.payload ?? { prompt: "SECRET PROMPT with the input" }),
    o.result === undefined ? (state === "done" ? JSON.stringify({ category: "rent" }) : null) : JSON.stringify(o.result),
    o.createdAt ?? new Date().toISOString(),
    o.endedAt === undefined ? (ended ? new Date().toISOString() : null) : o.endedAt,
    state === "done" ? JSON.stringify({ inputTokens: 1, outputTokens: 2, costUsd: 0.01 }) : null,
  ]);
  await t.pool.query("INSERT INTO job (id, pool_id, agent_id, idempotency_key, request_hash, work_id, metadata, created_at) VALUES ($1,$2,'cat',$3,'h',$4,$5,$6)", [
    id,
    o.pool ?? "p1",
    "key-" + id,
    "w-" + id,
    o.metadata === undefined ? null : JSON.stringify(o.metadata),
    o.createdAt ?? new Date().toISOString(),
  ]);
};
const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
const ids = (body: { jobs: { id: string }[] }) => body.jobs.map((j) => j.id);

describe("GET /v1/jobs (a list)", () => {
  it("lists the caller's pool's jobs newest first, with the same fields as one job and no result", async () => {
    await mkJob("j-old", { createdAt: ago(3), metadata: { ref: "a" } });
    await mkJob("j-new", { createdAt: ago(1) });
    await mkJob("j-other-pool", { pool: "p2", createdAt: ago(0.5) });
    await mkJob("j-run", { state: "running", createdAt: ago(0.1), endedAt: null });
    const r = await get("/v1/jobs");
    expect(r.status).toBe(200);
    const body = await r.json();
    expect(ids(body)).toEqual(["j-run", "j-new", "j-old"]);
    for (const j of body.jobs) expect(j).not.toHaveProperty("result");
    const one = await (await get("/v1/jobs/j-old")).json();
    const { result: _r, ...oneWithoutResult } = one;
    expect(body.jobs[2]).toEqual(oneWithoutResult);
    expect(body.jobs[2]).toMatchObject({ id: "j-old", state: "succeeded", agent: "cat", metadata: { ref: "a" }, traceId: "w-j-old", usage: { costUsd: 0.01 } });
  });
  it("another pool's app token sees only its own jobs", async () => {
    await mkJob("j-1");
    await mkJob("j-2", { pool: "p2" });
    expect(ids(await (await get("/v1/jobs")).json())).toEqual(["j-1"]);
    expect(ids(await (await get("/v1/jobs", { authorization: "Bearer a2" })).json())).toEqual(["j-2"]);
  });
  it("the worker token is refused: only an app lists jobs", async () => {
    expect((await get("/v1/jobs", { authorization: `Bearer ${WORKER}` })).status).toBe(401);
    expect((await get("/v1/jobs", {})).status).toBe(401);
  });
  it("`since` keeps the jobs created at that time or after it; `limit` is 50 by default and 200 at most", async () => {
    for (let i = 0; i < 205; i++) await mkJob("n" + String(i).padStart(3, "0"), { createdAt: new Date(Date.now() - (300 - i) * 1000).toISOString() });
    expect((await (await get("/v1/jobs")).json()).jobs).toHaveLength(50);
    expect((await (await get("/v1/jobs?limit=7")).json()).jobs).toHaveLength(7);
    expect((await (await get("/v1/jobs?limit=500")).json()).jobs).toHaveLength(200);
    const cut = new Date(Date.now() - 100 * 1000).toISOString();
    const since = (await (await get(`/v1/jobs?since=${encodeURIComponent(cut)}&limit=200`)).json()).jobs;
    expect(since.length).toBeGreaterThan(0);
    expect(since.length).toBeLessThanOrEqual(101);
    expect(since.every((j: { createdAt: string }) => j.createdAt >= cut)).toBe(true);
  });
  it("a limit or a time that is not valid is a 400; nothing at all is an empty list", async () => {
    for (const q of ["limit=0", "limit=-1", "limit=abc", "limit=1.5", "since=yesterday", "since="]) expect((await get(`/v1/jobs?${q}`)).status, q).toBe(400);
    expect(await (await get("/v1/jobs")).json()).toEqual({ jobs: [] });
  });
  it("ties on the time keep a stable order (newest first, then by id, descending)", async () => {
    const same = ago(1);
    await mkJob("a", { createdAt: same });
    await mkJob("b", { createdAt: same });
    expect(ids(await (await get("/v1/jobs")).json())).toEqual(["b", "a"]);
  });
});

describe("retention: the result and the content go at 7 days, the metadata at 90", () => {
  it("a result under 7 days old is there; at 7 days it is null with resultExpired; a job that did not succeed has neither field", async () => {
    await mkJob("fresh", { endedAt: ago(6) });
    await mkJob("stale", { endedAt: ago(8) });
    await mkJob("bad", { state: "failed", endedAt: ago(8) });
    const f = await (await get("/v1/jobs/fresh")).json();
    expect(f.result).toEqual({ category: "rent" });
    expect(f).not.toHaveProperty("resultExpired");
    const s = await (await get("/v1/jobs/stale")).json();
    expect(s.result).toBeNull();
    expect(s.resultExpired).toBe(true);
    expect(s).toMatchObject({ id: "stale", state: "succeeded", usage: { costUsd: 0.01 }, traceId: "w-stale" }); // the metadata is still there
    const b = await (await get("/v1/jobs/bad")).json();
    expect(b).not.toHaveProperty("result");
    expect(b).not.toHaveProperty("resultExpired");
  });
  it("expireJobContent clears the result, the prompt (it holds the input) and the trace of a job ended 7 days ago, and keeps its metadata", async () => {
    const { expireJobContent } = await import("./routes");
    await mkJob("stale", { endedAt: ago(8), metadata: { ref: "x" } });
    await mkJob("fresh", { endedAt: ago(2) });
    await mkJob("running", { state: "running", endedAt: null, createdAt: ago(30) });
    await t.pool.query("INSERT INTO run_event (work_id, seq, kind, body) VALUES ('w-stale',1,'text',$1), ('w-fresh',1,'text',$2)", [JSON.stringify({ t: "SECRET TRACE" }), JSON.stringify({ t: "kept" })]);
    expect(await expireJobContent(t.pool)).toBe(1);
    const w = (await t.pool.query("SELECT result, payload, usage, state FROM work WHERE id = 'w-stale'")).rows[0];
    expect(w.result).toBeNull();
    expect(JSON.stringify(w.payload)).not.toContain("SECRET");
    expect(w.usage).toMatchObject({ costUsd: 0.01 }); // usage and cost are metadata
    expect((await t.pool.query("SELECT 1 FROM run_event WHERE work_id = 'w-stale'")).rowCount).toBe(0);
    expect((await t.pool.query("SELECT 1 FROM run_event WHERE work_id = 'w-fresh'")).rowCount).toBe(1);
    expect((await t.pool.query("SELECT result FROM work WHERE id = 'w-fresh'")).rows[0].result).toEqual({ category: "rent" });
    expect(await expireJobContent(t.pool)).toBe(0); // again: nothing left to do
    expect(await (await get("/v1/jobs/stale")).json()).toMatchObject({ result: null, resultExpired: true, metadata: { ref: "x" } });
  });
  it("after 90 days a job is gone: 404 unknown_or_expired, and not in a list; a job at 89 days is still there", async () => {
    await mkJob("ancient", { endedAt: ago(91), createdAt: ago(92) });
    await mkJob("older", { endedAt: ago(89), createdAt: ago(90) });
    expect(await purgeOldJobs(t.pool)).toBe(1);
    const r = await get("/v1/jobs/ancient");
    expect(r.status).toBe(404);
    expect((await r.json()).error.code).toBe("unknown_or_expired");
    expect((await get("/v1/jobs/older")).status).toBe(200);
    expect(ids(await (await get("/v1/jobs")).json())).toEqual(["older"]);
    const never = await get("/v1/jobs/never-existed");
    expect(never.status).toBe(404);
    expect((await never.json()).error.code).toBe("unknown_or_expired"); // one answer: the app cannot tell a job that never was from one that is gone
  });
  it("a job that has not ended is never purged or expired, however old", async () => {
    const { expireJobContent } = await import("./routes");
    await mkJob("slow", { state: "running", endedAt: null, createdAt: ago(200) });
    expect(await purgeOldJobs(t.pool)).toBe(0);
    expect(await expireJobContent(t.pool)).toBe(0);
    expect((await get("/v1/jobs/slow")).status).toBe(200);
  });
});

describe("traceUrl", () => {
  const withTemplate = async (template: string | undefined) => {
    const s = createApi({ db: t.pool, extraRoutes: [createJobRoutes(t.pool, { traceUrlTemplate: template })] });
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
    return { s, url: `http://127.0.0.1:${(s.address() as AddressInfo).port}` };
  };
  it("is null when the runtime has no template (standalone), in a job and in a list", async () => {
    await mkJob("j1");
    expect((await (await get("/v1/jobs/j1")).json()).traceUrl).toBeNull();
    expect((await (await get("/v1/jobs")).json()).jobs[0].traceUrl).toBeNull();
  });
  it("is the template with {id} replaced by the encoded trace id, in a job and in a list", async () => {
    await mkJob("j1");
    const { s, url } = await withTemplate("https://hub.example.test/t/runs?run={id}");
    try {
      expect((await (await fetch(url + "/v1/jobs/j1", { headers: H })).json()).traceUrl).toBe("https://hub.example.test/t/runs?run=w-j1");
      expect((await (await fetch(url + "/v1/jobs", { headers: H })).json()).jobs[0].traceUrl).toBe("https://hub.example.test/t/runs?run=w-j1");
    } finally {
      s.closeAllConnections();
      s.close();
    }
  });
  it("a template without {id}, or that is not https (http only for localhost), is refused when the routes are made", async () => {
    const { parseTraceUrlTemplate } = await import("./routes");
    expect(parseTraceUrlTemplate(undefined)).toBeUndefined();
    expect(parseTraceUrlTemplate("")).toBeUndefined();
    expect(parseTraceUrlTemplate("https://h.example/runs/{id}")).toBe("https://h.example/runs/{id}");
    expect(parseTraceUrlTemplate("http://localhost:3000/runs/{id}")).toBe("http://localhost:3000/runs/{id}");
    for (const bad of ["https://h.example/runs", "http://h.example/runs/{id}", "javascript:{id}", "//h/{id}", "https://h.example/{id}/{id}", "not a url {id}"]) expect(() => parseTraceUrlTemplate(bad), bad).toThrow();
  });
});
