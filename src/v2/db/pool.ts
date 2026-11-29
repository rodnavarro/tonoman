import { Pool } from "pg";

/** The `pg` pool of runtime-api. `url` is a Postgres connection string. */
export function openPool(url: string): Pool {
  const pool = new Pool({ connectionString: url, max: 10 });
  // The database can close an idle connection (a restart, a failover). Without a handler, Node ends
  // the process on that error. The pool drops the bad connection and opens a new one on the next query.
  pool.on("error", (e) => process.stderr.write(`database: an idle connection failed: ${e.message}\n`));
  return pool;
}
