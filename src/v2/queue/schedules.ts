// Schedules (docs/v2/contract.md, "Queue rules"). Each runtime-api instance runs a tick each 15 s.
// The tick claims the due `schedule` rows with SKIP LOCKED, so two instances never make the same
// run. It skips a row whose last run is still open, adds a `skill_run` work item, and moves
// `next_run_at`. A run that was missed for a long time runs once; it does not catch up.
import { randomUUID } from "node:crypto";
import { CronExpressionParser } from "cron-parser";
import type { Pool } from "pg";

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
export async function upsertSchedule(db: Pool, s: ScheduleInput): Promise<void> {
  const tz = s.tz ?? "UTC";
  const next = nextRun(s.cron, tz, new Date()); // throws first, so a bad cron is never stored
  await db.query(
    `INSERT INTO schedule (id, agent_id, pool_id, skill, cron, tz, next_run_at, enabled, input)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (id) DO UPDATE SET agent_id = excluded.agent_id, pool_id = excluded.pool_id, skill = excluded.skill,
       enabled = excluded.enabled, input = excluded.input,
       next_run_at = CASE WHEN schedule.cron = excluded.cron AND schedule.tz = excluded.tz THEN schedule.next_run_at ELSE excluded.next_run_at END,
       cron = excluded.cron, tz = excluded.tz`,
    [s.id, s.agentId, s.poolId, s.skill, s.cron, tz, next, s.enabled ?? true, s.input ? JSON.stringify(s.input) : null],
  );
}

/** Makes the runs that are due. Returns how many it made. */
export async function tickSchedules(db: Pool, now: Date = new Date()): Promise<number> {
  const c = await db.connect();
  let made = 0;
  try {
    await c.query("BEGIN");
    const due = (
      await c.query(
        `SELECT s.id, s.agent_id, s.pool_id, s.skill, s.cron, s.tz, s.input,
                EXISTS (SELECT 1 FROM work w WHERE w.id = s.last_work_id AND w.state IN ('queued','running')) AS open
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
      if (s.open) {
        await c.query("UPDATE schedule SET next_run_at = $2 WHERE id = $1", [s.id, next]);
        continue;
      }
      const runId = randomUUID();
      const workId = randomUUID();
      await c.query("INSERT INTO skill_run (id, schedule_id, agent_id, skill) VALUES ($1, $2, $3, $4)", [runId, s.id, s.agent_id, s.skill]);
      await c.query("INSERT INTO work (id, kind, pool_id, ref_id, payload) VALUES ($1, 'skill_run', $2, $3, $4)", [
        workId, s.pool_id, runId, JSON.stringify({ schedule: s.id, skillRun: runId, agent: s.agent_id, skill: s.skill, body: s.skill, input: s.input ?? { agent: s.agent_id } }),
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
