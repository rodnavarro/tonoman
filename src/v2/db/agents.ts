// The readers of the `agent` table that serve a pool's workers and jobs. An agent that the Cloud roster no longer
// names is disabled (`enabled = false`): it is not in the worker roster and takes no job. One place, so no reader forgets.
import type { Pool } from "pg";

/** The agents a pool's workers are told about, with their config. The version counts disabled agents too: a removal changes it. */
export async function rosterAgents(db: Pool, poolId: string): Promise<{ id: string; source: string; config: unknown; config_version: number }[]> {
  return (await db.query("SELECT id, source, config, config_version FROM agent WHERE pool_id = $1 AND enabled ORDER BY id", [poolId])).rows;
}

/**
 * The version of the pool's roster: ONE counter on the pool row (migration 0018). A trigger raises it by 1 for every change of an agent of the pool, in the same transaction as the change (an insert, an
 * update of any column, a delete; an agent that moves to another pool raises both pools), and nothing lowers it, so a number that a worker holds is never reached again. A worker asks
 * `GET /v1/roster?since=<version>` and gets 304 on the same number. (It was the highest counter of the agents, which did not move for an agent below the highest, and then the sum, which fell when an
 * agent moved away and could equal an old number by chance.)
 */
export async function rosterVersion(db: Pool, poolId: string): Promise<number> {
  return (await db.query("SELECT roster_version AS v FROM pool WHERE id = $1", [poolId])).rows[0]?.v ?? 0;
}

/** The config of an agent that may take a job on this pool, or nothing. */
export async function agentConfigForJobs(db: Pool, poolId: string, agentId: string): Promise<unknown | undefined> {
  return (await db.query("SELECT config FROM agent WHERE id = $1 AND pool_id = $2 AND enabled", [agentId, poolId])).rows[0]?.config;
}

/**
 * Is this agent of the pool, and enabled? A disabled agent (Cloud no longer names it, or an operator turned it off) is not
 * served: nothing new starts on its name (a message, a Skill run, schedule rows, a job). Work that is already running for it can
 * still report and be cancelled, so the work-item routes do not ask.
 */
export async function agentIsServed(db: Pool, poolId: string, agentId: string): Promise<boolean> {
  return (await db.query("SELECT 1 FROM agent WHERE id = $1 AND pool_id = $2 AND enabled", [agentId, poolId])).rowCount! > 0;
}

export async function agentTakesJobs(db: Pool, poolId: string, agentId: string): Promise<boolean> {
  return (await agentConfigForJobs(db, poolId, agentId)) !== undefined;
}
