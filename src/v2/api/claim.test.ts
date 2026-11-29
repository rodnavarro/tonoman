// A claim belongs to a worker that proves it is alive. A poll whose client is gone can still win a claim on the
// server (its connection looks open until the close is noticed, and a write to a closed socket still succeeds). So a
// new claim holds the item only for a short time, until the worker's first heartbeat. Without one, the item goes to
// another worker. It does not wait for the 30 s lease.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import * as net from "node:net";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { makeTestDb, type TestDb } from "../db/testdb";
import { createApi, hashToken } from "./server";
import { enqueueWork, getWork, claimWork, heartbeatWork, CLAIM_LEASE_SECONDS, LEASE_SECONDS } from "../queue/work";
import { ApiClient } from "../worker/client";
import { runWorkerLoop } from "../worker/loop";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 }); // these tests share one Postgres with the other test files and wait for real polls, so a busy machine needs room

let t: TestDb;
let srv: Server;
let port: number;
const TOKEN = "claim-token";
const CLAIM_LEASE = 2; // seconds; the server of this test uses a short claim lease so the test is quick

beforeAll(async () => {
  t = await makeTestDb("claim");
  srv = createApi({ db: t.pool, claimLeaseSeconds: CLAIM_LEASE });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  port = (srv.address() as AddressInfo).port;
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
async function until(f: () => Promise<boolean>, ms = 15_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await f()) return;
    await sleep(25);
  }
  throw new Error("timed out waiting");
}

describe("the lease of a new claim", () => {
  it("a claim holds the item for a short time, and the first heartbeat makes it the full lease", async () => {
    const id = await enqueueWork(t.pool, { kind: "job", poolId: "p1", payload: {} });
    await claimWork(t.pool, { poolId: "p1", workerId: "w1" });
    const secsLeft = async () => Number((await t.pool.query("SELECT extract(epoch FROM (lease_until - now()))::float8 s FROM work WHERE id=$1", [id])).rows[0].s);
    expect(await secsLeft()).toBeLessThanOrEqual(CLAIM_LEASE_SECONDS + 1);
    expect(CLAIM_LEASE_SECONDS).toBeLessThan(LEASE_SECONDS);
    await heartbeatWork(t.pool, id, "w1");
    expect(await secsLeft()).toBeGreaterThan(LEASE_SECONDS - 3);
  });

  it("the claim lease can be set by the caller", async () => {
    const id = await enqueueWork(t.pool, { kind: "job", poolId: "p1", payload: {} });
    await claimWork(t.pool, { poolId: "p1", workerId: "w1", claimLeaseSeconds: 1 });
    const s = Number((await t.pool.query("SELECT extract(epoch FROM (lease_until - now()))::float8 s FROM work WHERE id=$1", [id])).rows[0].s);
    expect(s).toBeLessThanOrEqual(1.5);
  });
});

describe("a poll that claims and is never confirmed", () => {
  /** A client that sends a long poll and then never reads, never heartbeats and never closes: a worker that is gone. */
  function deadPoll(workerId: string): net.Socket {
    const s = net.connect(port, "127.0.0.1");
    s.write(`GET /v1/work?wait=30 HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${TOKEN}\r\nx-worker-id: ${workerId}\r\nConnection: keep-alive\r\n\r\n`);
    s.pause();
    return s;
  }

  it("the item goes to the other worker within the claim lease, not after 30 s", async () => {
    const ghost = deadPoll("ghost");
    try {
      await sleep(300); // the server holds the poll open
      const id = await enqueueWork(t.pool, { kind: "job", poolId: "p1", payload: { n: 1 } });
      // The ghost's poll takes the item first: nobody else is polling yet.
      await until(async () => (await getWork(t.pool, id))!.leaseOwner === "ghost");
      expect((await getWork(t.pool, id))!.attempts).toBe(1);

      const ran: string[] = [];
      const ac = new AbortController();
      const done = runWorkerLoop({ client: new ApiClient(`http://127.0.0.1:${port}`, TOKEN), slots: 1, version: "t", pollWaitSeconds: 1, handler: async (item) => { ran.push(item.id); return { state: "done" }; } }, ac.signal);
      try {
        const started = Date.now();
        await until(async () => (await getWork(t.pool, id))!.state === "done", 12_000);
        expect(Date.now() - started).toBeLessThan(10_000); // about the claim lease of 2 s, and far from 30 s
        expect(ran).toEqual([id]);
        expect((await getWork(t.pool, id))!.attempts).toBe(2);
      } finally {
        ac.abort();
        await done;
      }
    } finally {
      ghost.destroy();
    }
  });

  it("a worker that does heartbeat keeps its item for as long as it runs: another worker never takes it", async () => {
    const ran: string[] = [];
    const mk = (name: string) => {
      const ac = new AbortController();
      const done = runWorkerLoop(
        { client: new ApiClient(`http://127.0.0.1:${port}`, TOKEN), slots: 1, version: "t", pollWaitSeconds: 1, heartbeatMs: 300, handler: async (item) => { ran.push(`${name}:${item.id}`); await sleep(CLAIM_LEASE * 1000 * 2.5); return { state: "done" }; } },
        ac.signal,
      );
      return async () => (ac.abort(), done);
    };
    const stopA = mk("a");
    const stopB = mk("b");
    try {
      const id = await enqueueWork(t.pool, { kind: "job", poolId: "p1", payload: {} });
      await until(async () => (await getWork(t.pool, id))!.state === "done", 20_000);
      expect(ran).toHaveLength(1); // run once, for 5 s: longer than two claim leases
      expect((await getWork(t.pool, id))!.attempts).toBe(1);
    } finally {
      await stopA();
      await stopB();
    }
  });
});

describe("the first heartbeat goes out when the worker takes the item, before any setup", () => {
  const startWorker = (name: string, handler: (id: string) => Promise<void>) => {
    const ac = new AbortController();
    const done = runWorkerLoop(
      // No heartbeatMs: the default. The claim lease of this server is 2 s, so a first heartbeat that waited a whole second would be late.
      { client: new ApiClient(`http://127.0.0.1:${port}`, TOKEN), slots: 1, version: "t", pollWaitSeconds: 1, handler: async (item) => (await handler(`${name}:${item.id}`), { state: "done" as const }) },
      ac.signal,
    );
    return async () => (ac.abort(), done);
  };
  const secsLeft = async (id: string) => Number((await t.pool.query("SELECT extract(epoch FROM (lease_until - now()))::float8 s FROM work WHERE id=$1", [id])).rows[0].s);

  it("right after the worker has the item, its lease is already the full lease (a slow first setup is covered from the start)", async () => {
    let started = false;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const stop = startWorker("a", async () => { started = true; await gate; });
    try {
      const id = await enqueueWork(t.pool, { kind: "job", poolId: "p1", payload: {} });
      await until(async () => started);
      await sleep(300); // well before a heartbeat that waits a second
      expect(await secsLeft(id)).toBeGreaterThan(LEASE_SECONDS - 3);
    } finally {
      release();
      await stop();
    }
  });

  it("a worker that is slow to do anything with a new item, longer than the claim lease, is not taken over", async () => {
    const ran: string[] = [];
    const slow = async (id: string) => { ran.push(id); await sleep(CLAIM_LEASE * 1000 * 1.5); }; // longer than the claim lease, with nothing else happening
    const stopA = startWorker("a", slow);
    const stopB = startWorker("b", slow);
    try {
      const id = await enqueueWork(t.pool, { kind: "job", poolId: "p1", payload: {} });
      await until(async () => (await getWork(t.pool, id))!.state === "done", 20_000);
      expect(ran).toHaveLength(1);
      expect((await getWork(t.pool, id))!.attempts).toBe(1);
    } finally {
      await stopA();
      await stopB();
    }
  });
});
