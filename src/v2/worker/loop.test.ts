import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { makeTestDb, type TestDb } from "../db/testdb";
import { enqueueWork, getWork, cancelWork } from "../queue/work";
import { createApi, hashToken } from "../api/server";
import { ApiClient } from "./client";
import { runWorkerLoop, type Handler } from "./loop";
vi.setConfig({ testTimeout: 20_000 }); // these tests wait for real polls, and the suite runs many files at once

let t: TestDb;
let srv: Server;
let url: string;
const TOKEN = "tok-loop";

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
  for (const tb of ["run_event", "work", "worker", "pool"]) await t.pool.query(`DELETE FROM ${tb}`);
  await t.pool.query("INSERT INTO pool (id, name, token_hash) VALUES ('p1','one',$1)", [hashToken(TOKEN)]);
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(f: () => Promise<boolean>, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await f()) return;
    await sleep(50);
  }
  throw new Error("timed out waiting");
}
const start = (handler: Handler, slots = 1, ac = new AbortController()) => {
  const done = runWorkerLoop({ client: new ApiClient(url, TOKEN), slots, version: "t", handler, pollWaitSeconds: 1 }, ac.signal);
  return { ac, done };
};
const state = async (id: string) => (await getWork(t.pool, id))!.state;

describe("worker loop", () => {
  it("runs a work item and posts its result", async () => {
    const id = await enqueueWork(t.pool, { kind: "job", poolId: "p1", payload: { n: 2 } });
    const w = start(async (item) => ({ state: "done", result: { twice: (item.payload as { n: number }).n * 2 } }));
    await until(async () => (await state(id)) === "done");
    expect((await getWork(t.pool, id))!.result).toEqual({ twice: 4 });
    w.ac.abort();
    await w.done;
  });

  it("fails the item when the handler throws", async () => {
    const id = await enqueueWork(t.pool, { kind: "job", poolId: "p1", payload: {} });
    const w = start(async () => { throw new Error("boom"); });
    await until(async () => (await state(id)) === "failed");
    expect((await getWork(t.pool, id))!.error).toContain("boom");
    w.ac.abort();
    await w.done;
  });

  it("sends a heartbeat each second while work runs, so the lease is kept", async () => {
    const id = await enqueueWork(t.pool, { kind: "job", poolId: "p1", payload: {} });
    const w = start(async (_i, ctx) => { await sleep(2500); ctx.signal.throwIfAborted(); return { state: "done" }; });
    await until(async () => (await getWork(t.pool, id))!.state === "running");
    const first = (await t.pool.query("SELECT lease_until FROM work WHERE id=$1", [id])).rows[0].lease_until as Date;
    await sleep(1600);
    const later = (await t.pool.query("SELECT lease_until FROM work WHERE id=$1", [id])).rows[0].lease_until as Date;
    expect(later.getTime()).toBeGreaterThan(first.getTime());
    await until(async () => (await state(id)) === "done");
    w.ac.abort();
    await w.done;
  });

  it("a cancel stops the handler within 1 second of the next heartbeat", async () => {
    const id = await enqueueWork(t.pool, { kind: "job", poolId: "p1", payload: {} });
    let stoppedAt = 0;
    const w = start(async (_i, ctx) => {
      await new Promise<void>((r) => ctx.signal.addEventListener("abort", () => r(), { once: true }));
      stoppedAt = Date.now();
      return { state: "cancelled" };
    });
    await until(async () => (await getWork(t.pool, id))!.state === "running");
    const cancelledAt = Date.now();
    await cancelWork(t.pool, id);
    await until(async () => (await state(id)) === "cancelled");
    expect(stoppedAt - cancelledAt).toBeLessThan(1500);
    w.ac.abort();
    await w.done;
  });

  it("two workers of one pool share the jobs", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) ids.push(await enqueueWork(t.pool, { kind: "job", poolId: "p1", payload: {} }));
    const ran = { a: 0, b: 0 };
    const mk = (k: "a" | "b"): Handler => async () => { ran[k]++; await sleep(300); return { state: "done" }; };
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
    const id = await enqueueWork(t.pool, { kind: "job", poolId: "p1", payload: {} });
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
    for (let i = 0; i < 2; i++) await enqueueWork(t.pool, { kind: "job", poolId: "p1", payload: {} });
    let now = 0, peak = 0;
    const w = start(async () => { now++; peak = Math.max(peak, now); await sleep(1500); now--; return { state: "done" }; }, 2);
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
    await enqueueWork(t.pool, { kind: "job", poolId: "p1", payload: {} });
    const ac = new AbortController();
    const done = runWorkerLoop({ client, slots: 1, version: "t", pollWaitSeconds: 1, onAlive: () => times.push(Date.now()), handler: async () => { ran.from = Date.now(); await sleep(ms); ran.to = Date.now(); return { state: "done" }; } }, ac.signal);
    await until(async () => (await t.pool.query("SELECT state FROM work")).rows[0].state === "done", 15_000);
    ac.abort();
    await done;
    return { times, ran };
  }

  it("while a long job runs, the worker keeps saying it is alive (about each second)", async () => {
    const { times } = await aliveTimesDuring(3200, new ApiClient(url, TOKEN));
    // The poll that took the item, then a heartbeat each second until the job ends.
    expect(times.length).toBeGreaterThanOrEqual(4);
    const gaps = times.slice(1).map((x, i) => x - times[i]);
    expect(Math.max(...gaps)).toBeLessThan(2000);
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
