import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { makeTestDb, type TestDb } from "../db/testdb";
import { migrate } from "../db/migrations";
import { enqueueWork, claimWork, releaseWork, CLAIM_LEASE_SECONDS, heartbeatWork, finishWork, cancelWork, getWork, MAX_ATTEMPTS } from "./work";
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 }); // these tests share one Postgres with the other test files and wait for real polls, so a busy machine needs room

let t: TestDb;
beforeAll(async () => {
  t = await makeTestDb("work");
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await t.pool.query("DELETE FROM work");
  await t.pool.query("DELETE FROM worker");
  await t.pool.query("DELETE FROM pool");
  await t.pool.query("INSERT INTO pool (id, name) VALUES ('p1','one'), ('p2','two')");
});

const expire = (id: string) => t.pool.query("UPDATE work SET lease_until = now() - interval '1 second' WHERE id = $1", [id]);

describe("migrate", () => {
  it("is safe to run again and from two callers at once", async () => {
    const [a, b] = await Promise.all([migrate(t.pool), migrate(t.pool)]);
    expect(a.concat(b)).toEqual([]);
  });
});

describe("claim", () => {
  it("gives a work item to one worker only", async () => {
    await enqueueWork(t.pool, { kind: "job", poolId: "p1", payload: { n: 1 } });
    const got = await Promise.all(Array.from({ length: 6 }, (_, i) => claimWork(t.pool, { poolId: "p1", workerId: `w${i}` })));
    expect(got.filter(Boolean)).toHaveLength(1);
    const w = got.find(Boolean)!;
    expect(w.attempt).toBe(1);
    expect(w.payload).toEqual({ n: 1 });
    // A new claim holds the item for the short claim lease. The first heartbeat makes it the full lease (claim.test.ts).
    expect(w.leaseUntil.getTime()).toBeGreaterThan(Date.now() + (CLAIM_LEASE_SECONDS - 2) * 1000);
    expect(w.leaseUntil.getTime()).toBeLessThanOrEqual(Date.now() + (CLAIM_LEASE_SECONDS + 1) * 1000);
  });

  it("a pool holds at most slots_cap running items: a claim beyond the cap gets nothing (it waits, it does not fail), and the next claim after one ends gets the next item", async () => {
    await t.pool.query("UPDATE pool SET slots_cap = 2 WHERE id = 'p1'");
    for (let i = 0; i < 4; i++) await enqueueWork(t.pool, { kind: "job", poolId: "p1", payload: { n: i } });
    const a = await claimWork(t.pool, { poolId: "p1", workerId: "w1" });
    const b = await claimWork(t.pool, { poolId: "p1", workerId: "w2" });
    expect(a && b).toBeTruthy();
    expect(await claimWork(t.pool, { poolId: "p1", workerId: "w3" })).toBeNull(); // at the cap: not an error, nothing yet
    expect(await finishWork(t.pool, a!.id, "w1", { state: "done" })).toBe(true);
    const c = await claimWork(t.pool, { poolId: "p1", workerId: "w3" });
    expect(c).not.toBeNull();
    expect(await claimWork(t.pool, { poolId: "p1", workerId: "w4" })).toBeNull(); // b and c are running again
  });

  it("the cap is per pool: a pool at its cap does not hold back another pool, and a cap of one pool is not the other's", async () => {
    await t.pool.query("UPDATE pool SET slots_cap = 1 WHERE id = 'p1'");
    await t.pool.query("UPDATE pool SET slots_cap = 3 WHERE id = 'p2'");
    for (const p of ["p1", "p1", "p2", "p2", "p2", "p2"]) await enqueueWork(t.pool, { kind: "job", poolId: p, payload: {} });
    expect(await claimWork(t.pool, { poolId: "p1", workerId: "a" })).not.toBeNull();
    expect(await claimWork(t.pool, { poolId: "p1", workerId: "a" })).toBeNull();
    const two = [await claimWork(t.pool, { poolId: "p2", workerId: "b" }), await claimWork(t.pool, { poolId: "p2", workerId: "b" }), await claimWork(t.pool, { poolId: "p2", workerId: "b" })];
    expect(two.every(Boolean)).toBe(true);
    expect(await claimWork(t.pool, { poolId: "p2", workerId: "b" })).toBeNull();
  });

  it("claims that come at the same moment never pass the cap", async () => {
    await t.pool.query("UPDATE pool SET slots_cap = 2 WHERE id = 'p1'");
    for (let i = 0; i < 8; i++) await enqueueWork(t.pool, { kind: "job", poolId: "p1", payload: { n: i } });
    const got = await Promise.all(Array.from({ length: 8 }, (_, i) => claimWork(t.pool, { poolId: "p1", workerId: `w${i}` })));
    expect(got.filter(Boolean)).toHaveLength(2);
  });

  it("an item whose lease ran out does not count as running: a worker that took its place does not need a second slot", async () => {
    await t.pool.query("UPDATE pool SET slots_cap = 1 WHERE id = 'p1'");
    await enqueueWork(t.pool, { kind: "job", poolId: "p1", payload: {} });
    const a = await claimWork(t.pool, { poolId: "p1", workerId: "w1" });
    await expire(a!.id);
    const again = await claimWork(t.pool, { poolId: "p1", workerId: "w2" });
    expect(again?.id).toBe(a!.id); // the dead worker's slot is free, and it is taken by the retry
  });

  it("takes work of its own pool only", async () => {
    await enqueueWork(t.pool, { kind: "job", poolId: "p2", payload: {} });
    expect(await claimWork(t.pool, { poolId: "p1", workerId: "w" })).toBeNull();
    expect(await claimWork(t.pool, { poolId: "p2", workerId: "w" })).not.toBeNull();
  });

  it("takes the oldest item first", async () => {
    const a = await enqueueWork(t.pool, { kind: "job", poolId: "p1", payload: {} });
    const b = await enqueueWork(t.pool, { kind: "job", poolId: "p1", payload: {} });
    expect((await claimWork(t.pool, { poolId: "p1", workerId: "w" }))!.id).toBe(a);
    expect((await claimWork(t.pool, { poolId: "p1", workerId: "w" }))!.id).toBe(b);
  });
});

describe("lease and heartbeat", () => {
  it("a heartbeat extends the lease and keeps the item from being claimed", async () => {
    const id = await enqueueWork(t.pool, { kind: "job", poolId: "p1", payload: {} });
    await claimWork(t.pool, { poolId: "p1", workerId: "w1" });
    expect(await heartbeatWork(t.pool, id, "w1")).toEqual({ cancel: false });
    expect(await claimWork(t.pool, { poolId: "p1", workerId: "w2" })).toBeNull();
  });

  it("a worker that does not own the item cannot heartbeat it", async () => {
    const id = await enqueueWork(t.pool, { kind: "job", poolId: "p1", payload: {} });
    await claimWork(t.pool, { poolId: "p1", workerId: "w1" });
    expect(await heartbeatWork(t.pool, id, "w2")).toBeNull();
  });

  it("another worker takes an item whose lease ran out", async () => {
    const id = await enqueueWork(t.pool, { kind: "job", poolId: "p1", payload: {} });
    await claimWork(t.pool, { poolId: "p1", workerId: "w1" });
    await expire(id);
    const again = await claimWork(t.pool, { poolId: "p1", workerId: "w2" });
    expect(again).toMatchObject({ id, attempt: 2 });
    expect(await heartbeatWork(t.pool, id, "w1")).toBeNull();
  });

  it(`fails the item after ${MAX_ATTEMPTS} lost leases`, async () => {
    const id = await enqueueWork(t.pool, { kind: "job", poolId: "p1", payload: {} });
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      expect(await claimWork(t.pool, { poolId: "p1", workerId: `w${i}` })).not.toBeNull();
      await expire(id);
    }
    expect(await claimWork(t.pool, { poolId: "p1", workerId: "w9" })).toBeNull();
    const w = await getWork(t.pool, id);
    expect(w).toMatchObject({ state: "failed", error: "worker_lost", attempts: MAX_ATTEMPTS });
  });
});

describe("release", () => {
  it("gives the item back, with its attempt not counted", async () => {
    const id = await enqueueWork(t.pool, { kind: "job", poolId: "p1", payload: {} });
    await claimWork(t.pool, { poolId: "p1", workerId: "w1" });
    expect(await releaseWork(t.pool, id, "w2")).toBe(false);
    expect(await releaseWork(t.pool, id, "w1")).toBe(true);
    expect(await claimWork(t.pool, { poolId: "p1", workerId: "w2" })).toMatchObject({ id, attempt: 1 });
  });
});

describe("result and cancel", () => {
  it("stores the result of the owner and ends the item", async () => {
    const id = await enqueueWork(t.pool, { kind: "job", poolId: "p1", payload: {} });
    await claimWork(t.pool, { poolId: "p1", workerId: "w1" });
    expect(await finishWork(t.pool, id, "w2", { state: "done" })).toBe(false);
    expect(await finishWork(t.pool, id, "w1", { state: "done", result: { ok: 1 } })).toBe(true);
    expect(await getWork(t.pool, id)).toMatchObject({ state: "done", result: { ok: 1 } });
    expect(await claimWork(t.pool, { poolId: "p1", workerId: "w1" })).toBeNull();
  });

  it("cancels a queued item at once", async () => {
    const id = await enqueueWork(t.pool, { kind: "job", poolId: "p1", payload: {} });
    await cancelWork(t.pool, id);
    expect((await getWork(t.pool, id))!.state).toBe("cancelled");
    expect(await claimWork(t.pool, { poolId: "p1", workerId: "w1" })).toBeNull();
  });

  it("tells a running item to stop on its next heartbeat", async () => {
    const id = await enqueueWork(t.pool, { kind: "job", poolId: "p1", payload: {} });
    await claimWork(t.pool, { poolId: "p1", workerId: "w1" });
    await cancelWork(t.pool, id);
    expect(await heartbeatWork(t.pool, id, "w1")).toEqual({ cancel: true });
    await finishWork(t.pool, id, "w1", { state: "cancelled" });
    expect((await getWork(t.pool, id))!.state).toBe("cancelled");
  });
});
