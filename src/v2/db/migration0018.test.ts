// The upgrade of a database that has 0001-0017 to 0018 (the roster version is a counter of the pool): the counter starts at what the workers hold now (the sum of the agents' counters, as the version
// was), so they keep their 304 until the next change, and every change after that moves it up.
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { Pool } from "pg";
import { MIGRATIONS, migrate } from "./migrations";
import { rosterVersion } from "./agents";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });
const ADMIN_URL = process.env.TONOMAN_V2_TEST_PG ?? "postgres://postgres:localdev@127.0.0.1:16800/postgres";
const DB = "v2_engine_test_migration0018";
let admin: Pool;
let pool: Pool;

beforeAll(async () => {
  admin = new Pool({ connectionString: ADMIN_URL, max: 1 });
  await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${DB}`);
  const u = new URL(ADMIN_URL);
  u.pathname = `/${DB}`;
  pool = new Pool({ connectionString: u.toString(), max: 4 });
});
afterAll(async () => {
  await pool.end();
  await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
  await admin.end();
});

describe("0018 on a database that has 0001-0017", () => {
  it("0018 follows 0017", () => {
    const ids = MIGRATIONS.map((m) => m.id);
    expect(ids.slice(ids.indexOf("0018_pool_roster_version") - 1, ids.indexOf("0018_pool_roster_version") + 1)).toEqual(["0017_skill_run_guard_idx", "0018_pool_roster_version"]);
  });
  it("the counter starts at the sum the workers hold, 0018 and the later ones run, and a change after it moves the version up by at least one", async () => {
    const c = await pool.connect();
    try {
      await c.query("CREATE TABLE schema_migration (id text PRIMARY KEY, at timestamptz NOT NULL DEFAULT now())");
      for (const m of MIGRATIONS.slice(0, MIGRATIONS.findIndex((x) => x.id === "0018_pool_roster_version"))) {
        await c.query(m.sql);
        await c.query("INSERT INTO schema_migration (id) VALUES ($1)", [m.id]);
      }
    } finally {
      c.release();
    }
    await pool.query("INSERT INTO pool (id, name) VALUES ('p1','one'), ('p2','two')");
    await pool.query("INSERT INTO agent (id, pool_id, config, config_version) VALUES ('a','p1','{}',5), ('b','p1','{}',2), ('c','p2','{}',7)");
    const later = MIGRATIONS.slice(MIGRATIONS.findIndex((x) => x.id === "0018_pool_roster_version")).map((m) => m.id); // 0018 and what came after it
    expect(await migrate(pool)).toEqual(later);
    expect(await rosterVersion(pool, "p1")).toBe(7); // 5 + 2: what a worker holds now
    expect(await rosterVersion(pool, "p2")).toBe(7);
    expect(await migrate(pool)).toEqual([]);
    await pool.query("UPDATE agent SET config = '{\"x\":1}', config_version = config_version + 1 WHERE id = 'b'");
    expect(await rosterVersion(pool, "p1")).toBeGreaterThan(7);
    expect(await rosterVersion(pool, "p2")).toBe(7);
  });
});
