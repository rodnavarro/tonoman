import { Pool } from "pg";

/** The `pg` pool of runtime-api. `url` is a Postgres connection string. */
export function openPool(url: string): Pool {
  return new Pool({ connectionString: url, max: 10 });
}
