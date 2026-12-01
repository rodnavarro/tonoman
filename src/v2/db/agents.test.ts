// The version of a pool's roster: a worker asks `GET /v1/roster?since=<version>` and gets 304 while it is the same. It must move on ANY change of ANY agent (found on a stack: it was the highest
// counter of the pool's agents, so a change to an agent whose counter was below that highest did not move it, and the workers kept the old config until restarted).
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { makeTestDb, type TestDb } from "./testdb";
import { rosterVersion } from "./agents";
import { applyRoster } from "../cloud/link";
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

let t: TestDb;
beforeAll(async () => {
  t = await makeTestDb("rosterversion");
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  for (const tb of ["skill_run", "work", "agent", "pool"]) await t.pool.query(`DELETE FROM ${tb}`);
  await t.pool.query("INSERT INTO pool (id, name) VALUES ('p1','one'), ('p2','two')");
});

const agent = (id: string, version: number, pool = "p1", enabled = true) => t.pool.query("INSERT INTO agent (id, pool_id, config, config_version, enabled) VALUES ($1,$2,'{}',$3,$4)", [id, pool, version, enabled]);
const bump = (id: string) => t.pool.query("UPDATE agent SET config = '{\"x\":1}', config_version = config_version + 1 WHERE id = $1", [id]);

describe("rosterVersion", () => {
  it("a pool with no agent is 0", async () => {
    expect(await rosterVersion(t.pool, "p1")).toBe(0);
  });
  it("a change of the agent with the LOWER counter moves the version (the highest counter does not move)", async () => {
    await agent("a", 5);
    await agent("b", 1);
    const before = await rosterVersion(t.pool, "p1");
    await bump("b"); // b: 1 -> 2, still below a's 5
    expect(await rosterVersion(t.pool, "p1")).toBeGreaterThan(before);
  });
  it("a change of the agent with the higher counter moves it too; no change does not move it; every change moves it by at least one", async () => {
    await agent("a", 5);
    await agent("b", 1);
    const v0 = await rosterVersion(t.pool, "p1");
    expect(await rosterVersion(t.pool, "p1")).toBe(v0);
    await bump("a");
    const v1 = await rosterVersion(t.pool, "p1");
    expect(v1).toBeGreaterThan(v0);
    await bump("b");
    await bump("b");
    expect(await rosterVersion(t.pool, "p1")).toBeGreaterThanOrEqual(v1 + 2);
  });
  it("a new agent, and a disabled one (a removal is a change: its counter went up), move it", async () => {
    await agent("a", 2);
    const v0 = await rosterVersion(t.pool, "p1");
    await agent("b", 1);
    const v1 = await rosterVersion(t.pool, "p1");
    expect(v1).toBeGreaterThan(v0);
    await t.pool.query("UPDATE agent SET enabled = false, config_version = config_version + 1 WHERE id = 'b'");
    expect(await rosterVersion(t.pool, "p1")).toBeGreaterThan(v1);
  });
  it("another pool's agents do not count", async () => {
    await agent("a", 2);
    await agent("z", 9, "p2");
    expect(await rosterVersion(t.pool, "p1")).toBe(await rosterVersion(t.pool, "p1"));
    const v = await rosterVersion(t.pool, "p1");
    await bump("z");
    expect(await rosterVersion(t.pool, "p1")).toBe(v);
  });
  it("through the real Cloud link (applyRoster): a changed agent whose counter is below the pool's highest moves the version, an unchanged roster does not", async () => {
    const entry = (guid: string, extra: Record<string, unknown> = {}) => ({ guid, name: guid, channel: "slack", ...extra }) as never;
    await applyRoster(t.pool, "p1", { version: 1, agents: [entry("a"), entry("b")] } as never);
    for (let i = 0; i < 3; i++) await applyRoster(t.pool, "p1", { version: 2 + i, agents: [entry("a", { n: i }), entry("b")] } as never); // a: counter goes up, b stays at 1
    const high = await rosterVersion(t.pool, "p1");
    expect((await t.pool.query("SELECT max(config_version)::int AS m FROM agent")).rows[0].m).toBeGreaterThan(1);
    await applyRoster(t.pool, "p1", { version: 9, agents: [entry("a", { n: 2 }), entry("b")] } as never); // the same roster again
    expect(await rosterVersion(t.pool, "p1")).toBe(high);
    await applyRoster(t.pool, "p1", { version: 10, agents: [entry("a", { n: 2 }), entry("b", { receipts: { entities: ["x"] } })] } as never); // only b changes, and b is the lower counter
    expect(await rosterVersion(t.pool, "p1")).toBeGreaterThan(high);
  });
  it("an agent that moves to another pool: the version of NEITHER pool falls (the sum of counters fell for the old one and could match an old number by chance); both rise", async () => {
    await agent("a", 3);
    await agent("b", 4);
    await agent("m", 2);
    const [old0, new0] = [await rosterVersion(t.pool, "p1"), await rosterVersion(t.pool, "p2")];
    await t.pool.query("UPDATE agent SET pool_id = 'p2', config_version = config_version + 1 WHERE id = 'm'");
    const [old1, new1] = [await rosterVersion(t.pool, "p1"), await rosterVersion(t.pool, "p2")];
    expect(old1).toBeGreaterThan(old0);
    expect(new1).toBeGreaterThan(new0);
    // moved back and forth: the numbers only go up, so a number a worker holds is never reached again
    const seen = new Set<number>([old0, old1]);
    for (let i = 0; i < 4; i++) {
      await t.pool.query("UPDATE agent SET pool_id = $1, config_version = config_version + 1 WHERE id = 'm'", [i % 2 === 0 ? "p1" : "p2"]);
      const v = await rosterVersion(t.pool, "p1");
      expect(seen.has(v), `p1 reached ${v} again`).toBe(false);
      seen.add(v);
    }
  });
  it("through the real Cloud link: an agent that Cloud moves from one pool of this runtime to another raises both versions", async () => {
    const entry = (guid: string) => ({ guid, name: guid, channel: "slack" }) as never;
    await applyRoster(t.pool, "p1", { version: 1, agents: [entry("a"), entry("m")] } as never);
    const [a0, b0] = [await rosterVersion(t.pool, "p1"), await rosterVersion(t.pool, "p2")];
    await applyRoster(t.pool, "p2", { version: 1, agents: [entry("m")] } as never); // m is taken over by p2
    expect(await rosterVersion(t.pool, "p2")).toBeGreaterThan(b0);
    expect(await rosterVersion(t.pool, "p1")).toBeGreaterThan(a0);
  });
  it("every writer of the table moves it, in its own transaction: an insert, an update of any column, a delete; a rolled-back change does not", async () => {
    await agent("a", 1);
    const v0 = await rosterVersion(t.pool, "p1");
    await t.pool.query("UPDATE agent SET enabled = false WHERE id = 'a'"); // not even the counter is touched: still a change
    const v1 = await rosterVersion(t.pool, "p1");
    expect(v1).toBeGreaterThan(v0);
    await t.pool.query("DELETE FROM agent WHERE id = 'a'");
    const v2 = await rosterVersion(t.pool, "p1");
    expect(v2).toBeGreaterThan(v1);
    const c = await t.pool.connect();
    try {
      await c.query("BEGIN");
      await c.query("INSERT INTO agent (id, pool_id, config) VALUES ('rolled','p1','{}')");
      await c.query("ROLLBACK");
    } finally {
      c.release();
    }
    expect(await rosterVersion(t.pool, "p1")).toBe(v2);
  });
  it("an update that changes nothing does not move it, and many changes in one statement move it", async () => {
    await agent("a", 1);
    await agent("b", 1);
    const v0 = await rosterVersion(t.pool, "p1");
    await t.pool.query("UPDATE agent SET config = config WHERE id = 'a'");
    expect(await rosterVersion(t.pool, "p1")).toBe(v0);
    await t.pool.query("UPDATE agent SET config = '{\"y\":2}'");
    expect(await rosterVersion(t.pool, "p1")).toBeGreaterThan(v0);
  });
  it("two OPPOSITE moves at once (one agent p1 -> p2, another p2 -> p1) never deadlock: the trigger locks the pool rows in one order (found by QA: 1 round in 40 gave 40P01)", async () => {
    await agent("m1", 1);
    await agent("m2", 1, "p2");
    let deadlocks = 0;
    let other = 0;
    const move = async (id: string, to: string) => {
      try {
        await t.pool.query("UPDATE agent SET pool_id = $2, config_version = config_version + 1 WHERE id = $1", [id, to]);
      } catch (e) {
        if ((e as { code?: string }).code === "40P01") deadlocks++;
        else other++;
      }
    };
    let at1 = true; // m1 is in p1 now, m2 in p2
    for (let round = 0; round < 300; round++) {
      await Promise.all(at1 ? [move("m1", "p2"), move("m2", "p1")] : [move("m1", "p1"), move("m2", "p2")]);
      at1 = !at1;
    }
    expect({ deadlocks, other }).toEqual({ deadlocks: 0, other: 0 });
    // and the two versions only went up (each round raised both by 2)
    expect(await rosterVersion(t.pool, "p1")).toBeGreaterThanOrEqual(600);
    expect(await rosterVersion(t.pool, "p2")).toBeGreaterThanOrEqual(600);
  }, 120_000);
});
