import { describe, it, expect, vi } from "vitest";
import { makeTestDb } from "./testdb";
import { openPool } from "./pool";
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 }); // these tests share one Postgres with the other test files and wait for real polls, so a busy machine needs room

describe("openPool", () => {
  it("survives the database closing an idle connection, and works again on the next query", async () => {
    const t = await makeTestDb("pool");
    const pool = openPool(t.url);
    try {
      await pool.query("SELECT 1");
      // End every other connection to this database, as a restart would.
      await t.pool.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND application_name = ''");
      await new Promise((r) => setTimeout(r, 300));
      expect((await pool.query("SELECT 1 AS ok")).rows[0].ok).toBe(1);
    } finally {
      await pool.end().catch(() => {});
      await t.drop();
    }
  });
});
