import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import type { TurnEvent, TurnRunner } from "../../core/contracts";
import { makeTestDb, type TestDb } from "../db/testdb";
import { createApi, hashToken } from "../api/server";
import { createJobRoutes } from "../jobs/routes";
import { ApiClient } from "../worker/client";
import { runWorkerLoop } from "../worker/loop";
import { makeHandler } from "../worker/main";
import { createRunRoutes } from "./routes";
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 }); // these tests share one Postgres with the other test files and wait for real polls, so a busy machine needs room

let t: TestDb;
let srv: Server;
let base: string;
const APP = "app-token";
const WORKER = "worker-token";
const H = { authorization: `Bearer ${APP}`, "content-type": "application/json" };
const schema = { type: "object", properties: { category: { type: "string" } }, required: ["category"] };
const job = (key: string) => ({ agent: "cat", input: { line: "RENT 1200" }, resultSchema: schema, idempotencyKey: key });

beforeAll(async () => {
  t = await makeTestDb("runs");
  srv = createApi({ db: t.pool, extraRoutes: [createJobRoutes(t.pool), createRunRoutes(t.pool)] });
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
  await t.pool.query(`INSERT INTO agent (id, pool_id, config) VALUES ('cat','p1','{"instructions":"Sort.","model":"m1"}')`);
});

const get = (path: string, headers: Record<string, string> = H) => fetch(base + path, { headers });
const post = (path: string, body: unknown) => fetch(base + path, { method: "POST", headers: H, body: JSON.stringify(body) });

function startWorker(runner: TurnRunner) {
  const ac = new AbortController();
  const done = runWorkerLoop({ client: new ApiClient(base, WORKER), slots: 2, version: "t", pollWaitSeconds: 1, handler: makeHandler({ inference: "subscription", apiUrl: base, makeRunner: () => runner }) }, ac.signal);
  return async () => { ac.abort(); await done; };
}
const answering = (text: string): TurnRunner => ({
  run: async function* () {
    yield { kind: "text", text: text.slice(0, 5) } as TurnEvent;
    yield { kind: "tool", tool: "Read", text: "file.txt" } as TurnEvent;
    yield { kind: "text", text: text.slice(5) } as TurnEvent;
    yield { kind: "done", final: text, usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 50, cacheWriteTokens: 5, costUsd: 0.0123, model: "haiku" } } as TurnEvent;
  },
});

describe("runs and traces", () => {
  it("a job's run has its trace: prompt, text, tool, usage, done, in order, with tokens and cost", async () => {
    const stop = startWorker(answering('{"category":"rent"}'));
    const { id } = await (await post("/v1/jobs", job("k1"))).json();
    const j = await (await get(`/v1/jobs/${id}?wait=10`)).json();
    expect(j.state).toBe("succeeded");

    const run = await (await get(`/v1/runs/${j.traceId}`)).json();
    expect(run).toMatchObject({ id: j.traceId, kind: "job", agent: "cat", jobId: id, state: "succeeded", model: "m1", tokens: { input: 100, output: 20, cacheRead: 50, cacheWrite: 5 }, costUsd: 0.0123 });
    expect(run.events.map((e: { kind: string }) => e.kind)).toEqual(["prompt", "text", "tool", "text", "usage", "done"]);
    expect(run.events.map((e: { seq: number }) => e.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(run.events[0].body.text).toContain("RENT 1200");
    expect(run.events[1].body.text).toBe('{"cat');
    expect(run.events[4].body).toMatchObject({ inputTokens: 100, costUsd: 0.0123 });
    await stop();
  });

  it("a failed run shows its error and the error event", async () => {
    const stop = startWorker({ run: async function* () { yield { kind: "error", err: new Error("throttled") } as TurnEvent; } });
    const { id } = await (await post("/v1/jobs", job("k2"))).json();
    const j = await (await get(`/v1/jobs/${id}?wait=10`)).json();
    const run = await (await get(`/v1/runs/${j.traceId}`)).json();
    expect(run).toMatchObject({ state: "failed", error: { code: "model_error", message: "throttled" } });
    expect(run.events.at(-1)).toMatchObject({ kind: "error", body: { message: "throttled" } });
    await stop();
  });

  it("lists runs newest first, with filters and paging", async () => {
    const stop = startWorker(answering('{"category":"a"}'));
    const ids: string[] = [];
    for (const k of ["a", "b", "c"]) {
      const { id } = await (await post("/v1/jobs", job(k))).json();
      ids.push((await (await get(`/v1/jobs/${id}?wait=10`)).json()).traceId);
    }
    await stop();
    const all = await (await get("/v1/runs")).json();
    expect(all.runs.map((r: { id: string }) => r.id)).toEqual([...ids].reverse());
    expect(all.next).toBeNull();
    const page = await (await get("/v1/runs?limit=2")).json();
    expect(page.runs).toHaveLength(2);
    const rest = await (await get(`/v1/runs?limit=2&before=${encodeURIComponent(page.next)}`)).json();
    expect(rest.runs.map((r: { id: string }) => r.id)).toEqual([ids[0]]);
    expect((await (await get("/v1/runs?state=failed")).json()).runs).toHaveLength(0);
    expect((await (await get("/v1/runs?state=succeeded&kind=job&agent=cat")).json()).runs).toHaveLength(3);
    expect((await get("/v1/runs?before=nope")).status).toBe(400);
  });

  it("a pool sees only its own runs, and needs the app token", async () => {
    const stop = startWorker(answering('{"category":"a"}'));
    const { id } = await (await post("/v1/jobs", job("x"))).json();
    const j = await (await get(`/v1/jobs/${id}?wait=10`)).json();
    await stop();
    expect((await get(`/v1/runs/${j.traceId}`, { authorization: "Bearer a2" })).status).toBe(404);
    expect((await (await get("/v1/runs", { authorization: "Bearer a2" })).json()).runs).toEqual([]);
    expect((await get("/v1/runs", { authorization: `Bearer ${WORKER}` })).status).toBe(401);
    expect((await get("/v1/runs/nope")).status).toBe(404);
  });

  it("a trace arrives while the run goes on", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const stop = startWorker({ run: async function* () { yield { kind: "text", text: "partial" } as TurnEvent; await gate; yield { kind: "done", final: '{"category":"z"}' } as TurnEvent; } });
    const { id } = await (await post("/v1/jobs", job("live"))).json();
    let seen: { events: { kind: string }[] } | null = null;
    for (let i = 0; i < 150 && !(seen?.events?.length); i++) { // up to 15 s: the trace is posted each 500 ms, on a busy machine too
      await new Promise((r) => setTimeout(r, 100));
      const j = await (await get(`/v1/jobs/${id}`)).json();
      if (j.state === "running") seen = await (await get(`/v1/runs/${j.traceId}`)).json();
    }
    expect(seen!.events.map((e) => e.kind)).toContain("prompt");
    release();
    expect((await (await get(`/v1/jobs/${id}?wait=10`)).json()).state).toBe("succeeded");
    await stop();
  });
});
