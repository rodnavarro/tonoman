// `tonoman api`: starts runtime-api. It reads its settings from the environment:
//   TONOMAN_V2_DATABASE_URL  Postgres connection string (required)
//   TONOMAN_V2_PORT          listen port (default 8080)
//   TONOMAN_V2_CONFIG        path to a JSON file with the pools to create (optional, standalone mode):
//                            { "pools": [{ "id": "p1", "name": "one", "workerTokenSha256": "<hex>" }] }
// It runs the migrations, then listens. It stops on SIGTERM or SIGINT.
import { promises as fs } from "node:fs";
import type { Pool } from "pg";
import { openPool } from "../db/pool";
import { migrate } from "../db/migrations";
import { createApi } from "./server";

export interface PoolSeed {
  id: string;
  name: string;
  workerTokenSha256?: string;
}

/** Creates or updates the pools of the config file. */
export async function seedPools(db: Pool, pools: PoolSeed[]): Promise<void> {
  for (const p of pools) {
    await db.query(
      `INSERT INTO pool (id, name, token_hash) VALUES ($1, $2, $3)
       ON CONFLICT (id) DO UPDATE SET name = excluded.name, token_hash = excluded.token_hash`,
      [p.id, p.name, p.workerTokenSha256 ?? null],
    );
  }
}

export async function runApi(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const url = env.TONOMAN_V2_DATABASE_URL;
  if (!url) throw new Error("TONOMAN_V2_DATABASE_URL is not set");
  const port = Number(env.TONOMAN_V2_PORT ?? 8080);
  const db = openPool(url);
  const ran = await migrate(db);
  if (ran.length) process.stdout.write(`migrations run: ${ran.join(", ")}\n`);
  if (env.TONOMAN_V2_CONFIG) {
    const cfg = JSON.parse(await fs.readFile(env.TONOMAN_V2_CONFIG, "utf8")) as { pools?: PoolSeed[] };
    await seedPools(db, cfg.pools ?? []);
  }
  const srv = createApi({ db });
  await new Promise<void>((r) => srv.listen(port, "0.0.0.0", r));
  process.stdout.write(`runtime-api listening on ${port}\n`);
  const stop = () => {
    srv.closeAllConnections();
    srv.close(() => void db.end().then(() => process.exit(0)));
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}
