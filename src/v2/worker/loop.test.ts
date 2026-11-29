import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { makeTestDb, type TestDb } from "../db/testdb";
import { enqueueWork, getWork, cancelWork } from "../queue/work";
import { createApi, hashToken } from "../api/server";
import { ApiClient } from "./client";
import { runWorkerLoop, type Handler } from "./loop";
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 }); // these tests share one Postgres with the other test files and wait for real polls, so a busy machine needs room

let t: TestDb;
let srv: Server;
let url: string;
// Each test has its own pool and token. A long poll of a worker that a test stopped can still be open on the server for a
// moment, and it must not be able to take the next test's work. In its own pool, it cannot.
let TOKEN = "tok-loop";
let POOL = "p1";
let poolCount = 0;

beforeAll(async () => {
  t = await makeTestDb("loop");
  srv = createApi({ db: t.pool });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
});
afterAll(async () => {
  srv.closeAllConnections();
  srv.close();
  await t.drop();
});
beforeEach(async () => {
  for (const tb of ["run_event", "work", "worker"]) await t.pool.query(`DELETE FROM ${tb}`);
  poolCount++;
  POOL = `p${poolCount}`;
  TOKEN = `tok-loop-${poolCount}`;
  await t.pool.query("INSERT INTO pool (id, name, token_hash) VALUES ($1, $1, $2)", [POOL, hashToken(TOKEN)]);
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
/** Waits for a condition, and says whether it came true before the deadline. A fixed delay would be a guess about a busy machine. */
async function waitFor(cond: () => boolean, ms = 15_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await sleep(20);
  }
  return cond();
}
const start = (handler: Handler, slots = 1, ac = new AbortController(), extra: { heartbeatMs?: number } = {}) => {
  const done = runWorkerLoop({ client: new ApiClient(url, TOKEN), slots, version: "t", handler, pollWaitSeconds: 1, ...extra }, ac.signal);
  return { ac, done };
};
const state = async (id: string) => (await getWork(t.pool, id))!.state;

describe("worker loop", () => {
  it("runs a work item and posts its result", async () => {
    const id = await enqueueWork(t.pool, { kind: "job", poolId: POOL, payload: { n: 2 } });
    const w = start(async (item) => ({ state: "done", result: { twice: (item.payload as { n: number }).n * 2 } }));
    await until(async () => (await state(id)) === "done");
    expect((await getWork(t.pool, id))!.result).toEqual({ twice: 4 });
    w.ac.abort();
    await w.done;
  });

  it("fails the item when the handler throws", async () => {
    const id = await enqueueWork(t.pool, { kind: "job", poolId: POOL, payload: {} });
    const w = start(async () => { throw new Error("boom"); });
    await until(async () => (await state(id)) === "failed");
    expect((await getWork(t.pool, id))!.error).toContain("boom");
    w.ac.abort();
    await w.done;
  });

  it("sends a heartbeat each second while work runs, so the lease is kept", async () => {
    const id = await enqueueWork(t.pool, { kind: "job", poolId: POOL, payload: {} });
    // The handler runs until the test lets it go, so the lease has as long as it needs to be extended.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const w = start(async (_i, ctx) => { await gate; ctx.signal.throwIfAborted(); return { state: "done" }; });
    await until(async () => (await getWork(t.pool, id))!.state === "running");
    const lease = async () => ((await t.pool.query("SELECT lease_until FROM work WHERE id=$1", [id])).rows[0].lease_until as Date).getTime();
    const first = await lease();
    await until(async () => (await lease()) > first, 15_000); // a heartbeat extended the lease
    release();
    await until(async () => (await state(id)) === "done");
    w.ac.abort();
    await w.done;
  });

  it("a cancel stops the handler within 1 second of the next heartbeat", async () => {
    const id = await enqueueWork(t.pool, { kind: "job", poolId: POOL, payload: {} });
    let stoppedAt = 0;
    const w = start(async (_i, ctx) => {
      await new Promise<void>((r) => ctx.signal.addEventListener("abort", () => r(), { once: true }));
      stoppedAt = Date.now();
      return { state: "cancelled" };
    }, 1, new AbortController(), { heartbeatMs: 100 }); // the cancel arrives with the next heartbeat: 15 times the margin
    await until(async () => (await getWork(t.pool, id))!.state === "running");
    const cancelledAt = Date.now();
    await cancelWork(t.pool, id);
    await until(async () => (await state(id)) === "cancelled");
    expect(stoppedAt - cancelledAt).toBeLessThan(1500);
    w.ac.abort();
    await w.done;
  });

  // The other tests give the worker a short heartbeat, so they stay fast. This one does NOT pass heartbeatMs: it
  // tests the default, which the contract says is about a second. A default of 10 s must fail it.
  it("with the default heartbeat, a cancel reaches the handler within 3 seconds", async () => {
    const id = await enqueueWork(t.pool, { kind: "job", poolId: POOL, payload: {} });
    let stoppedAt = 0;
    const w = start(async (_i, ctx) => {
      await new Promise<void>((r) => ctx.signal.addEventListener("abort", () => r(), { once: true }));
      stoppedAt = Date.now();
      return { state: "cancelled" };
    });
    try {
      await until(async () => (await getWork(t.pool, id))!.state === "running");
      const cancelledAt = Date.now();
      await cancelWork(t.pool, id);
      await until(async () => stoppedAt > 0, 6000);
      expect(stoppedAt - cancelledAt).toBeLessThan(3000);
      await until(async () => (await state(id)) === "cancelled");
    } finally {
      w.ac.abort(); // a failed assertion must not leave a worker that takes the next test's work
      await w.done;
    }
  });

  it("two workers of one pool share the jobs", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) ids.push(await enqueueWork(t.pool, { kind: "job", poolId: POOL, payload: {} }));
    const ran = { a: 0, b: 0 };
    // A job is held until BOTH workers are running one. If the jobs are not shared, the wait ends at its deadline and the
    // assertions below fail. A delay would only hope that the second worker was fast enough.
    const mk = (k: "a" | "b"): Handler => async () => { ran[k]++; await waitFor(() => ran.a > 0 && ran.b > 0, 10_000); return { state: "done" }; };
    const a = start(mk("a"));
    const b = start(mk("b"));
    await until(async () => (await Promise.all(ids.map(state))).every((s) => s === "done"));
    expect(ran.a).toBeGreaterThan(0);
    expect(ran.b).toBeGreaterThan(0);
    expect(ran.a + ran.b).toBe(6);
    a.ac.abort(); b.ac.abort();
    await Promise.all([a.done, b.done]);
  });

  it("a killed worker's job runs again on the other worker", async () => {
    const id = await enqueueWork(t.pool, { kind: "job", poolId: POOL, payload: {} });
    // Worker A takes the item and then is killed: no result, no more heartbeats.
    const a = start((_i, ctx) => new Promise((r) => ctx.signal.addEventListener("abort", () => r({ state: "cancelled" }), { once: true })));
    await until(async () => (await getWork(t.pool, id))!.state === "running");
    a.ac.abort();
    await a.done;
    await t.pool.query("UPDATE work SET lease_until = now() - interval '1 second' WHERE id=$1", [id]);
    const b = start(async () => ({ state: "done", result: { by: "b" } }));
    await until(async () => (await state(id)) === "done");
    expect(await getWork(t.pool, id)).toMatchObject({ attempts: 2, result: { by: "b" } });
    b.ac.abort();
    await b.done;
  });

  it("runs as many items at once as it has slots", async () => {
    for (let i = 0; i < 2; i++) await enqueueWork(t.pool, { kind: "job", poolId: POOL, payload: {} });
    let now = 0, peak = 0, started = 0;
    // Each item is held until both have started (`started` only goes up, so the first to leave does not hide the second).
    // One slot would never get there, and the wait ends at its deadline with peak 1.
    const w = start(async () => { now++; started++; peak = Math.max(peak, now); await waitFor(() => started >= 2, 8_000); now--; return { state: "done" }; }, 2);
    await until(async () => (await t.pool.query("SELECT count(*)::int n FROM work WHERE state='done'")).rows[0].n === 2);
    expect(peak).toBe(2);
    w.ac.abort();
    await w.done;
  });
});

describe("the liveness signal", () => {
  /** Runs one item that takes `ms`, and returns when the worker said it was alive. */
  async function aliveTimesDuring(ms: number, client: ApiClient) {
    const times: number[] = [];
    const ran = { from: 0, to: 0 };
    await enqueueWork(t.pool, { kind: "job", poolId: POOL, payload: {} });
    const ac = new AbortController();
    const done = runWorkerLoop({ client, slots: 1, version: "t", pollWaitSeconds: 1, heartbeatMs: 100, onAlive: () => times.push(Date.now()), handler: async () => { ran.from = Date.now(); await sleep(ms); ran.to = Date.now(); return { state: "done" }; } }, ac.signal);
    await until(async () => (await t.pool.query("SELECT state FROM work")).rows[0].state === "done", 15_000);
    ac.abort();
    await done;
    return { times, ran };
  }

  it("while a long job runs, the worker keeps saying it is alive (a heartbeat every 100 ms here)", async () => {
    const { times, ran } = await aliveTimesDuring(2000, new ApiClient(url, TOKEN));
    // Only the time the job ran counts: before and after it, polls say it too. About 20 heartbeats are due; the
    // margin is 4 times fewer, and the longest silence may be 10 times the interval.
    const during = times.filter((x) => x >= ran.from && x <= ran.to);
    expect(during.length).toBeGreaterThanOrEqual(5);
    const edges = [ran.from, ...during, ran.to];
    const gaps = edges.slice(1).map((x, i) => x - edges[i]);
    expect(Math.max(...gaps)).toBeLessThan(1000);
  });

  it("when the heartbeat cannot reach runtime-api, the worker does NOT say it is alive", async () => {
    class DeafClient extends ApiClient {
      override async heartbeat(): Promise<{ cancel: boolean }> {
        throw new Error("runtime-api is not reachable");
      }
    }
    const client = new DeafClient(url, TOKEN);
    const { times, ran } = await aliveTimesDuring(2500, client);
    // While the handler ran, the heartbeats failed, so nothing touched the signal: it went stale.
    expect(times.filter((x) => x > ran.from && x < ran.to)).toEqual([]);
  });
});
