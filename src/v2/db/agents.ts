// The readers of the `agent` table that serve a pool's workers and jobs. An agent that the Cloud roster no longer
// names is disabled (`enabled = false`): it is not in the worker roster and takes no job. One place, so no reader forgets.
import type { Pool } from "pg";

/** The agents a pool's workers are told about, with their config. The version counts disabled agents too: a removal changes it. */
export async function rosterAgents(db: Pool, poolId: string): Promise<{ id: string; source: string; config: unknown; config_version: number }[]> {
  return (await db.query("SELECT id, source, config, config_version FROM agent WHERE pool_id = $1 AND enabled ORDER BY id", [poolId])).rows;
}

/**
 * The version of the pool's roster: the SUM of the counters of its agents (disabled ones too). Each change of an agent raises that agent's counter by 1 and nothing lowers it, so the sum rises by at
 * least 1 on ANY change of ANY agent, and is the same when nothing changed. The highest counter was not enough: a change to an agent whose counter was below the highest did not move it, and the
 * workers (GET /v1/roster?since=<version> answers 304 on the same number) kept the old config until they were restarted. An agent that moves to another pool lowers the sum of the old pool: the
 * number is then different from the one a worker holds, which also gives it the new roster (it asks for 304 only on equality).
 */
export async function rosterVersion(db: Pool, poolId: string): Promise<number> {
  return (await db.query("SELECT coalesce(sum(config_version), 0)::int AS v FROM agent WHERE pool_id = $1", [poolId])).rows[0].v;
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
