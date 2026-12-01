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
});
