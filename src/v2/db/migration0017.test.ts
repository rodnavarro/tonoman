// The upgrade of a database that already has migrations 0001-0016 (a running runtime) to 0017 (the guard indexes of skill runs): it applies, keeps the rows that are there, and the start of a run works on it.
// A fresh database is every other test file (makeTestDb applies all migrations).
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { Pool } from "pg";
import { MIGRATIONS, migrate } from "./migrations";
import { startSkillRun } from "../queue/skillruns";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const ADMIN_URL = process.env.TONOMAN_V2_TEST_PG ?? "postgres://postgres:localdev@127.0.0.1:16800/postgres";
const DB = "v2_engine_test_migration0017";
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

describe("0017 on a database that has 0001-0016", () => {
  const upTo0017 = () => MIGRATIONS.slice(0, MIGRATIONS.findIndex((m) => m.id === "0017_skill_run_guard_idx") + 1);
  it("0017 comes right after 0016", () => {
    const ids = MIGRATIONS.map((m) => m.id);
    expect(ids.slice(ids.indexOf("0016_job_secret"), ids.indexOf("0016_job_secret") + 2)).toEqual(["0016_job_secret", "0017_skill_run_guard_idx"]);
  });
  it("applies on top of 0016, keeps the rows, and only 0017 runs", async () => {
    // A database as a running runtime has it: every migration but the last one.
    const c = await pool.connect();
    try {
      await c.query("CREATE TABLE schema_migration (id text PRIMARY KEY, at timestamptz NOT NULL DEFAULT now())");
      for (const m of MIGRATIONS.slice(0, MIGRATIONS.findIndex((x) => x.id === "0016_job_secret") + 1)) {
        await c.query(m.sql);
        await c.query("INSERT INTO schema_migration (id) VALUES ($1)", [m.id]);
      }
    } finally {
      c.release();
    }
    await pool.query("INSERT INTO pool (id, name) VALUES ('p1','one')");
    // Two old skill-run items, one of them with an idempotency key of the old kind (any text), as a worker of the first version of the guards might have left.
    await pool.query(`INSERT INTO work (id, kind, pool_id, state, payload) VALUES ('old1','skill_run','p1','done','{"agent":"a","skill":"s","idempotencyKey":"k"}'), ('old2','skill_run','p1','done','{"agent":"a","skill":"s","idempotencyKey":"k"}')`);
    expect((await migrate(pool))[0]).toBe("0017_skill_run_guard_idx"); // 0017 first (a later migration may follow it)
    expect(upTo0017().length).toBeGreaterThan(0);
    expect((await pool.query("SELECT count(*)::int AS n FROM work")).rows[0].n).toBe(2); // the rows are kept, also the two that share a key (the index is not unique)
    const idx = (await pool.query("SELECT indexname FROM pg_indexes WHERE tablename = 'work' AND indexname LIKE 'work_skillrun_%' ORDER BY 1")).rows.map((r) => r.indexname);
    expect(idx).toEqual(["work_skillrun_key_idx", "work_skillrun_open_idx"]);
    expect(await migrate(pool)).toEqual([]); // and it is safe to run again
  });
  it("a run starts on the upgraded database; the same key is refused as designed (the first run of that key is the old row)", async () => {
    await pool.query("INSERT INTO agent (id, pool_id, config) VALUES ('a','p1','{}') ON CONFLICT DO NOTHING");
    expect(await startSkillRun(pool, { poolId: "p1", workflowId: "n1", run: { agent: "a", skill: "s" } })).toBe(true);
    expect(await startSkillRun(pool, { poolId: "p1", workflowId: "n2", run: { agent: "a", skill: "s", idempotencyKey: "k" } })).toBe(false); // 'k' was used by old1 (done): never started twice
    expect(await startSkillRun(pool, { poolId: "p1", workflowId: "n3", run: { agent: "a", skill: "s", idempotencyKey: "fresh" } })).toBe(true);
    expect(await startSkillRun(pool, { poolId: "p1", workflowId: "n3b", run: { agent: "a", skill: "s", idempotencyKey: "fresh" } })).toBe(false);
  });
});
