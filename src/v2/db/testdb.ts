// Test helper: one fresh, migrated database per test file on the shared dev Postgres.
// Set TONOMAN_V2_TEST_PG to change the server. The default is the local dev server.
import { Pool } from "pg";
import { migrate } from "./migrations";

const ADMIN_URL = process.env.TONOMAN_V2_TEST_PG ?? "postgres://postgres:localdev@127.0.0.1:16800/postgres";

export interface TestDb {
  pool: Pool;
  url: string;
  drop(): Promise<void>;
}

export async function makeTestDb(name: string): Promise<TestDb> {
  const dbName = `v2_engine_test_${name}`.replace(/[^a-z0-9_]/gi, "_").toLowerCase();
  const admin = new Pool({ connectionString: ADMIN_URL, max: 1 });
  // Test files run at the same time. CREATE DATABASE copies one template, and two at once can wait on
  // each other, so they take turns.
  await admin.query("SELECT pg_advisory_lock(7236002)");
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${dbName}`);
  } finally {
    await admin.query("SELECT pg_advisory_unlock(7236002)");
  }
  const u = new URL(ADMIN_URL);
  u.pathname = `/${dbName}`;
  const url = u.toString();
  const pool = new Pool({ connectionString: url, max: 8 });
  await migrate(pool);
  return {
    pool,
    url,
    async drop() {
      await pool.end();
      await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await admin.end();
    },
  };
}
