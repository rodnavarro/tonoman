// Migration 0019: every new row of `run_event` records the transaction that wrote it (the push of events follows transactions, not ids). A database that had 0001-0018 keeps its old rows (no transaction id,
// still pushed by the old id cursor); a fresh database gets the column too.
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { Pool } from "pg";
import { MIGRATIONS, migrate } from "./migrations";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });
const ADMIN_URL = process.env.TONOMAN_V2_TEST_PG ?? "postgres://postgres:localdev@127.0.0.1:16800/postgres";
const names = { up: "v2_engine_test_migration0019_up", fresh: "v2_engine_test_migration0019_fresh" };
let admin: Pool;
const pools: Record<string, Pool> = {};

beforeAll(async () => {
  admin = new Pool({ connectionString: ADMIN_URL, max: 1 });
  for (const db of Object.values(names)) {
    await admin.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${db}`);
    const u = new URL(ADMIN_URL);
    u.pathname = `/${db}`;
    pools[db] = new Pool({ connectionString: u.toString(), max: 2 });
  }
});
afterAll(async () => {
  for (const p of Object.values(pools)) await p.end();
  for (const db of Object.values(names)) await admin.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
  await admin.end();
});

const seed = async (p: Pool, work: string) => {
  await p.query("INSERT INTO pool (id, name) VALUES ('p1','one') ON CONFLICT DO NOTHING");
  await p.query("INSERT INTO work (id, kind, pool_id, state) VALUES ($1,'turn','p1','done')", [work]);
  await p.query("INSERT INTO run_event (work_id, seq, kind, body) VALUES ($1,1,'reply','{}')", [work]);
};

describe("0019 run_event.txid", () => {
  it("0019 is in the list once, after 0018", () => {
    const ids = MIGRATIONS.map((m) => m.id);
    expect(ids.filter((i) => i.startsWith("0019_"))).toEqual(["0019_run_event_txid"]);
    expect(ids.indexOf("0019_run_event_txid")).toBe(ids.indexOf("0018_pool_roster_version") + 1);
  });
  it("an upgraded database: the old row has no transaction id, a new row has one; a second run changes nothing", async () => {
    const p = pools[names.up]!;
    const c = await p.connect();
    try {
      await c.query("CREATE TABLE schema_migration (id text PRIMARY KEY, at timestamptz NOT NULL DEFAULT now())");
      for (const m of MIGRATIONS.slice(0, MIGRATIONS.findIndex((x) => x.id === "0019_run_event_txid"))) {
        await c.query(m.sql);
        await c.query("INSERT INTO schema_migration (id) VALUES ($1)", [m.id]);
      }
    } finally {
      c.release();
    }
    await seed(p, "old");
    expect((await migrate(p))[0]).toBe("0019_run_event_txid"); // later migrations may run after it
    await seed(p, "new");
    const rows = (await p.query("SELECT work_id, txid::text FROM run_event ORDER BY id")).rows;
    expect(rows[0]).toEqual({ work_id: "old", txid: null });
    expect(rows[1].work_id).toBe("new");
    expect(rows[1].txid).toMatch(/^\d+$/);
    expect(await migrate(p)).toEqual([]);
  });
  it("a fresh database has the column and fills it", async () => {
    const p = pools[names.fresh]!;
    const both = await Promise.all([migrate(p), migrate(p)]); // two starts at once (two replicas)
    expect(both.flat().filter((i) => i === "0019_run_event_txid")).toHaveLength(1);
    await seed(p, "w1");
    expect((await p.query("SELECT txid::text FROM run_event")).rows[0].txid).toMatch(/^\d+$/);
  });
});
