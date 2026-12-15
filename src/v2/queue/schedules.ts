// Schedules (docs/v2/contract.md, "Queue rules"). Each runtime-api instance runs a tick each 15 s.
// The tick claims the due `schedule` rows with SKIP LOCKED, so two instances never make the same
// run. It skips a row whose last run is still open, adds a `skill_run` work item, and moves
// `next_run_at`. A run that was missed for a long time runs once; it does not catch up.
import { randomUUID } from "node:crypto";
import { CronExpressionParser } from "cron-parser";
import type { Pool, PoolClient } from "pg";

type Db = Pick<Pool, "query">;

export const TICK_MS = 15_000;

/** PURE: the first time after `from` that `cron` (5 fields) matches, read in the time zone `tz`. Throws on a bad cron or zone. */
export function nextRun(cron: string, tz: string, from: Date): Date {
  return CronExpressionParser.parse(cron, { tz, currentDate: from }).next().toDate();
}

export interface ScheduleInput {
  id: string;
  agentId: string;
  poolId: string;
  skill: string;
  cron: string;
  tz?: string;
  enabled?: boolean;
  /** What the tick runs on: the input of the body that `skill` names. Default `{agent}`. */
  input?: Record<string, unknown>;
}

/** Creates or updates a schedule. The next run is set when the schedule is new or its cron or zone changed. */
/** A schedule id is taken: another pool or another agent made it. The row is not changed. */
export class ScheduleIdTaken extends Error {
  constructor(readonly id: string) {
    super(`the schedule id "${id}" belongs to another pool or agent`);
  }
}

/**
 * Creates or updates a schedule. An existing row is changed only by the pool and the agent that own it: the update has a
 * guard, so another pool that names the same id changes nothing (the id format is not the guard, because plan ids use the
 * agent's guid or its name). Returns false when the row was not written.
 */
export async function upsertSchedule(db: Db, s: ScheduleInput): Promise<boolean> {
  const tz = s.tz ?? "UTC";
  const next = nextRun(s.cron, tz, new Date()); // throws first, so a bad cron is never stored
  const r = await db.query(
    `INSERT INTO schedule (id, agent_id, pool_id, skill, cron, tz, next_run_at, enabled, input)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (id) DO UPDATE SET agent_id = excluded.agent_id, pool_id = excluded.pool_id, skill = excluded.skill,
       enabled = excluded.enabled, input = excluded.input,
       next_run_at = CASE WHEN schedule.cron = excluded.cron AND schedule.tz = excluded.tz THEN schedule.next_run_at ELSE excluded.next_run_at END,
       cron = excluded.cron, tz = excluded.tz
     WHERE schedule.pool_id = excluded.pool_id AND schedule.agent_id = excluded.agent_id
     RETURNING id`,
    [s.id, s.agentId, s.poolId, s.skill, s.cron, tz, next, s.enabled ?? true, s.input ? JSON.stringify(s.input) : null],
  );
  return (r.rowCount ?? 0) > 0;
}

/** Makes the runs that are due. Returns how many it made. */
export async function tickSchedules(db: Pool, now: Date = new Date()): Promise<number> {
  const c = await db.connect();
  let made = 0;
  try {
    await c.query("BEGIN");
    const due = (
      await c.query(
        `SELECT s.id, s.agent_id, s.pool_id, s.skill, s.cron, s.tz, s.input, s.next_run_at AS scheduled,
                EXISTS (SELECT 1 FROM agent a WHERE a.id = s.agent_id AND a.pool_id = s.pool_id AND a.enabled) AS served
         FROM schedule s WHERE s.enabled AND s.next_run_at IS NOT NULL AND s.next_run_at <= $1
         ORDER BY s.next_run_at FOR UPDATE OF s SKIP LOCKED`,
        [now],
      )
    ).rows;
    for (const s of due) {
      let next: Date;
      try {
        next = nextRun(s.cron, s.tz, now);
      } catch {
        // A cron that cannot be read must not stop the other schedules. Switch it off.
        await c.query("UPDATE schedule SET enabled = false WHERE id = $1", [s.id]);
        continue;
      }
      // An agent that is not served (disabled, or not in its pool) starts nothing. Its next run still moves on, so when it is
      // turned on again the next run is the next slot, not a burst of the slots it missed.
      if (!s.served) {
        await c.query("UPDATE schedule SET next_run_at = $2 WHERE id = $1", [s.id, next]);
        continue;
      }
      // One tick of a kind at a time for an agent, whichever row it comes from (an agent has a row on an
      // interval and a row for each brief time; v1 had one schedule that skipped an overlap). The lock makes
      // two runtime-api instances do not make a run for the same agent and body at the same time.
      // The lock is tried, never waited for: two instances that took the locks of two agents in opposite order would
      // wait on each other. A row whose lock another instance holds is left as it is; the next tick finds it still due.
      const got = await c.query("SELECT pg_try_advisory_xact_lock(hashtext($1)) AS got", [`${s.agent_id} / ${s.skill}`]);
      if (!got.rows[0].got) continue;
      const open = await c.query(
        `SELECT 1 FROM work w WHERE w.kind = 'skill_run' AND w.state IN ('queued','running')
           AND w.payload->>'body' = $1 AND w.payload->>'agent' = $2 LIMIT 1`,
        [s.skill, s.agent_id],
      );
      if (open.rowCount) {
        await c.query("UPDATE schedule SET next_run_at = $2 WHERE id = $1", [s.id, next]);
        continue;
      }
      const runId = randomUUID();
      const workId = randomUUID();
      await c.query("INSERT INTO skill_run (id, schedule_id, agent_id, skill) VALUES ($1, $2, $3, $4)", [runId, s.id, s.agent_id, s.skill]);
      await c.query("INSERT INTO work (id, kind, pool_id, ref_id, payload) VALUES ($1, 'skill_run', $2, $3, $4)", [
        workId, s.pool_id, runId, JSON.stringify({ schedule: s.id, skillRun: runId, agent: s.agent_id, skill: s.skill, body: s.skill, input: s.input ?? { agent: s.agent_id }, scheduledAt: new Date(s.scheduled).toISOString() }),
      ]);
      await c.query("UPDATE schedule SET last_work_id = $2, next_run_at = $3 WHERE id = $1", [s.id, workId, next]);
      made++;
    }
    await c.query("COMMIT");
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
  return made;
}

/**
 * Sets the rows of one agent's group (`skills` or `drops`): the rows in `rows` are created or updated, and the
 * agent's other rows of that group are removed. A row that did not change keeps its next run. All or nothing.
 */
export async function replaceSchedules(db: Pool, o: { poolId: string; agentId: string; group: "skills" | "drops"; rows: (ScheduleInput & { enabled?: boolean })[] }): Promise<void> {
  for (const r of o.rows) {
    if (!r.id.startsWith(`${o.group}:`)) throw new Error(`schedule ${r.id} is not in the group "${o.group}"`);
    if (r.agentId !== o.agentId || r.poolId !== o.poolId) throw new Error(`schedule ${r.id} is not for this agent`);
  }
  const c: PoolClient = await db.connect();
  try {
    await c.query("BEGIN");
    await c.query("DELETE FROM schedule WHERE pool_id = $1 AND agent_id = $2 AND id LIKE $3 AND NOT (id = ANY($4))", [o.poolId, o.agentId, `${o.group}:%`, o.rows.map((r) => r.id)]);
    // A row that is not written is one that another pool or agent owns. Nothing of this call is kept.
    for (const r of o.rows) if (!(await upsertSchedule(c, r))) throw new ScheduleIdTaken(r.id);
    await c.query("COMMIT");
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

/** Stores how a skill run ended. `workId` is the id of its work item. */
export async function endSkillRun(db: Pool, workId: string, state: "done" | "cancelled" | "failed"): Promise<void> {
  await db.query(
    "UPDATE skill_run SET state = $2, ended_at = now() WHERE id = (SELECT ref_id FROM work WHERE id = $1)",
    [workId, state],
  );
}

/** Starts the tick of this runtime-api instance. Returns a function that stops it. */
export function startScheduleTick(db: Pool, log: (s: string) => void = () => {}, everyMs = TICK_MS): () => void {
  const timer = setInterval(() => void tickSchedules(db).catch((e) => log(`schedule tick failed: ${(e as Error).message}`)), everyMs);
  timer.unref();
  return () => clearInterval(timer);
}
