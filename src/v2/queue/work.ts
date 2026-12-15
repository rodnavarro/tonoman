// The work queue: plain SQL functions over a `pg` pool. A worker claims one work item
// at a time with FOR UPDATE SKIP LOCKED. A lease says who owns the item and until when.
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";

export const LEASE_SECONDS = 30;
/**
 * How long a NEW claim holds an item, until the worker's first heartbeat makes it the full lease. A poll whose client is
 * gone can still win a claim (its connection looks open until the close is noticed, and a write to a closed socket still
 * succeeds), so a claim must be confirmed. A worker sends its first heartbeat about a second after it takes an item.
 * Ten seconds leaves room for a busy machine, and is three times shorter than waiting out the lease.
 */
export const CLAIM_LEASE_SECONDS = 10;
export const MAX_ATTEMPTS = 3;

export type WorkState = "queued" | "running" | "done" | "cancelled" | "failed";

export interface WorkRow {
  id: string;
  kind: string;
  poolId: string;
  refId: string | null;
  state: WorkState;
  attempts: number;
  payload: unknown;
  result: unknown;
  usage: unknown;
  error: string | null;
  leaseOwner: string | null;
  cancelRequested: boolean;
  createdAt: Date;
  endedAt: Date | null;
}

export interface Claimed {
  id: string;
  kind: string;
  attempt: number;
  leaseUntil: Date;
  payload: unknown;
  refId: string | null;
}

/** Adds a work item to the queue and returns its id. */
export async function enqueueWork(db: Pool, w: { kind: string; poolId: string; payload: unknown; refId?: string; id?: string }): Promise<string> {
  const id = w.id ?? randomUUID();
  await db.query("INSERT INTO work (id, kind, pool_id, ref_id, payload) VALUES ($1, $2, $3, $4, $5)", [id, w.kind, w.poolId, w.refId ?? null, JSON.stringify(w.payload ?? {})]);
  return id;
}

/** Ends the items whose lease ran out for the last time. Returns how many it ended. */
export async function failExhausted(db: Pool, poolId?: string): Promise<number> {
  const r = await db.query(
    `UPDATE work SET state = 'failed', error = 'worker_lost', ended_at = now(), lease_owner = NULL
     WHERE state = 'running' AND lease_until < now() AND attempts >= $1 AND ($2::text IS NULL OR pool_id = $2)
     RETURNING id, kind`,
    [MAX_ATTEMPTS, poolId ?? null],
  );
  const lostRuns = r.rows.filter((x) => x.kind === "skill_run").map((x) => x.id as string);
  if (lostRuns.length) await db.query("UPDATE skill_run SET state = 'failed', ended_at = now() WHERE id IN (SELECT ref_id FROM work WHERE id = ANY($1))", [lostRuns]);
  const turns = r.rows.filter((x) => x.kind === "turn").map((x) => x.id as string);
  if (turns.length) {
    // A lost turn fails, frees its conversation, and asks a worker to tell the channel (the v1 restart notice).
    await db.query("UPDATE turn SET state = 'failed', error = 'worker_lost', ended_at = now(), attempts = $2 WHERE id = ANY($1) AND state = 'running'", [turns, MAX_ATTEMPTS]);
    await db.query("UPDATE conversation SET open_turn_id = NULL WHERE open_turn_id = ANY($1)", [turns]);
    await db.query(
      `INSERT INTO work (id, kind, pool_id, ref_id, payload)
       SELECT gen_random_uuid()::text, 'notice', w.pool_id, c.id,
              jsonb_build_object('conversation', c.id, 'agent', c.agent_id, 'channel', c.channel, 'channelRef', c.channel_ref, 'notice', 'restart')
       FROM work w JOIN conversation c ON c.id = w.ref_id WHERE w.id = ANY($1)`,
      [turns],
    );
  }
  return r.rowCount ?? 0;
}

/**
 * Claims the oldest work item of the pool that is queued, or running with a lease that
 * ran out. One statement, so two workers never get the same item.
 */
/** A pool without a cap: no limit on recap runs from this rule. */
const RUN_SLOTS_UNCAPPED = 1_000_000;

export async function claimWork(db: Pool, o: { poolId: string; workerId: string; kinds?: string[]; claimLeaseSeconds?: number }): Promise<Claimed | null> {
  await failExhausted(db, o.poolId);
  // A run of a recap (`run-skill`) waits for its own recap turn while it holds a slot, so at most `slots_cap - 1` of them run at once (at least 1): the last slot is for the turn, a poll or a tick. Without this, every slot
  // held by a waiting run left the turn unclaimable (found on a stack with 2 slots). A pool with ONE slot cannot finish a recap (its run and its turn need two).
  // A pool holds at most `slots_cap` items that are running (a live lease). The pool's row is locked while the claim counts and takes, so claims that
  // come at the same moment pass one by one. At the cap the claim gets nothing: the worker's long poll waits and asks again. It is never an error.
  const c = await db.connect();
  try {
    await c.query("BEGIN");
    const cap = (await c.query("SELECT slots_cap FROM pool WHERE id = $1 FOR UPDATE", [o.poolId])).rows[0]?.slots_cap as number | undefined;
    if (cap !== undefined) {
      const live = (await c.query("SELECT count(*)::int AS n FROM work WHERE pool_id = $1 AND state = 'running' AND lease_until >= now()", [o.poolId])).rows[0].n as number;
      if (live >= cap) {
        await c.query("COMMIT");
        return null;
      }
    }
    const r = await c.query(
      `UPDATE work SET state = 'running', started_at = COALESCE(started_at, now()), lease_owner = $2, lease_until = now() + make_interval(secs => $3), attempts = attempts + 1,
         payload = CASE WHEN kind = 'auth_start' THEN payload || jsonb_build_object('worker', $2::text) ELSE payload END -- the worker that holds the pending login (cloud/signin.ts)
       WHERE id = (
         SELECT id FROM work
         WHERE pool_id = $1 AND attempts < $4 AND cancel_requested = false
           AND ($5::text[] IS NULL OR kind = ANY($5))
           AND (payload->>'pinWorker' IS NULL OR payload->>'pinWorker' = $2 OR created_at < now() - interval '30 seconds') -- an auth_code goes to the worker that holds the pending login (cloud/signin.ts)
           AND (state = 'queued' OR (state = 'running' AND lease_until < now()))
           AND (kind <> 'skill_run' OR payload->>'body' IS DISTINCT FROM 'run-skill' OR (
             SELECT count(*) FROM work r WHERE r.pool_id = $1 AND r.kind = 'skill_run' AND r.payload->>'body' = 'run-skill' AND r.state = 'running' AND r.lease_until >= now()) < $6)
           AND (kind <> 'turn' OR (
             (state <> 'queued' OR EXISTS (SELECT 1 FROM conversation c WHERE c.id = work.ref_id AND (c.ready_at IS NULL OR c.ready_at <= now())))
             AND NOT EXISTS (SELECT 1 FROM work o WHERE o.kind = 'turn' AND o.ref_id = work.ref_id AND o.id <> work.id AND o.state = 'running' AND o.lease_until >= now())))
         ORDER BY created_at, id
         FOR UPDATE SKIP LOCKED LIMIT 1)
       RETURNING id, kind, attempts, lease_until, payload, ref_id`,
      [o.poolId, o.workerId, o.claimLeaseSeconds ?? CLAIM_LEASE_SECONDS, MAX_ATTEMPTS, o.kinds ?? null, Math.max((cap ?? RUN_SLOTS_UNCAPPED) - 1, 1)],
    );
    await c.query("COMMIT");
    const row = r.rows[0];
    if (!row) return null;
    return { id: row.id, kind: row.kind, attempt: row.attempts, leaseUntil: row.lease_until, payload: row.payload, refId: row.ref_id };
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

/** Extends the lease of the owner. Returns null when the worker no longer owns the item. */
export async function heartbeatWork(db: Pool, id: string, workerId: string): Promise<{ cancel: boolean } | null> {
  const r = await db.query(
    `UPDATE work SET lease_until = now() + make_interval(secs => $3)
     WHERE id = $1 AND lease_owner = $2 AND state = 'running' AND lease_until >= now()
     RETURNING cancel_requested`,
    [id, workerId, LEASE_SECONDS],
  );
  const row = r.rows[0];
  return row ? { cancel: row.cancel_requested } : null;
}

/** Stores the end state of an item. Only the owner can do it. Returns false for anyone else. */
export async function finishWork(
  db: Pool,
  id: string,
  workerId: string,
  r: { state: "done" | "cancelled" | "failed"; result?: unknown; usage?: unknown; error?: string },
): Promise<boolean> {
  const q = await db.query(
    `UPDATE work SET state = $3, result = $4, usage = $5, error = $6, ended_at = now(), lease_owner = NULL
     WHERE id = $1 AND lease_owner = $2 AND state = 'running'`,
    [id, workerId, r.state, r.result === undefined ? null : JSON.stringify(r.result), r.usage === undefined ? null : JSON.stringify(r.usage), r.error ?? null],
  );
  return (q.rowCount ?? 0) > 0;
}

/** Gives a claimed item back to the queue, as if it was never claimed. For a claim whose worker went away before it got the answer. */
export async function releaseWork(db: Pool, id: string, workerId: string): Promise<boolean> {
  const r = await db.query(
    `UPDATE work SET state = 'queued', lease_owner = NULL, lease_until = NULL, attempts = attempts - 1
     WHERE id = $1 AND lease_owner = $2 AND state = 'running'`,
    [id, workerId],
  );
  return (r.rowCount ?? 0) > 0;
}

/** Cancels an item. A queued item ends at once. A running item learns it on its next heartbeat. */
export async function cancelWork(db: Pool, id: string): Promise<void> {
  await db.query(
    `UPDATE work SET
       cancel_requested = true,
       state = CASE WHEN state = 'queued' THEN 'cancelled' ELSE state END,
       ended_at = CASE WHEN state = 'queued' THEN now() ELSE ended_at END
     WHERE id = $1 AND state IN ('queued', 'running')`,
    [id],
  );
}

export async function getWork(db: Pool, id: string): Promise<WorkRow | null> {
  const r = await db.query("SELECT * FROM work WHERE id = $1", [id]);
  const x = r.rows[0];
  if (!x) return null;
  return {
    id: x.id, kind: x.kind, poolId: x.pool_id, refId: x.ref_id, state: x.state, attempts: x.attempts, payload: x.payload,
    result: x.result, usage: x.usage, error: x.error, leaseOwner: x.lease_owner, cancelRequested: x.cancel_requested,
    createdAt: x.created_at, endedAt: x.ended_at,
  };
}
