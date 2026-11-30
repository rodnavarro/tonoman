// Stores the calls that the model-server route of the gateway counted (openai.ts). A row has the shape of a call and nothing of its content.
import type { Pool } from "pg";
import type { CallRecord } from "./openai";

export function recordCalls(db: Pool): (c: CallRecord) => Promise<void> {
  return async (c) => {
    await db.query(
      `INSERT INTO gateway_call (at, work_id, key_name, upstream, model, path, status, bytes_in, bytes_out, ms, usage)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [c.at, c.workId ?? null, c.keyName ?? null, c.upstream, c.model ?? null, c.path, c.status, c.bytesIn, c.bytesOut, c.ms, c.usage ? JSON.stringify(c.usage) : null],
    );
  };
}

/** Calls are kept for 30 days. */
export async function purgeOldCalls(db: Pool, days = 30): Promise<void> {
  await db.query("DELETE FROM gateway_call WHERE at < now() - make_interval(days => $1)", [days]);
}
