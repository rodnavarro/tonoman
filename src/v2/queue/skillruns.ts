// Starting a run of a Skill as its own `skill_run` work item (the v2 home of Temporal's `startChild`).
// A run has a workflow id, as in v1: `skill:<agent>:<user>:<item>`. Starting a run whose id is still
// queued or running changes nothing and answers "already started". Once it has ended, the same id may
// start again, and the Skill's own guard (`skillGate`) decides whether it should.
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";

export interface SkillRunStart {
  poolId: string;
  workflowId: string;
  /** The v1 `RunSkillInput` of the run. */
  run: { agent: string; skill: string } & Record<string, unknown>;
}

/** Returns false when a run with this workflow id is already queued or running. */
export async function startSkillRun(db: Pool, s: SkillRunStart): Promise<boolean> {
  const c = await db.connect();
  try {
    await c.query("BEGIN");
    const runId = randomUUID();
    const ins = await c.query(
      `INSERT INTO work (id, kind, pool_id, ref_id, payload) VALUES ($1, 'skill_run', $2, $3, $4)
       ON CONFLICT (pool_id, (payload->>'workflowId')) WHERE kind = 'skill_run' AND state IN ('queued','running') AND payload->>'workflowId' IS NOT NULL DO NOTHING`,
      [randomUUID(), s.poolId, runId, JSON.stringify({ body: "run-skill", workflowId: s.workflowId, agent: s.run.agent, skill: s.run.skill, skillRun: runId, input: s.run })],
    );
    if (!ins.rowCount) {
      await c.query("ROLLBACK");
      return false;
    }
    await c.query("INSERT INTO skill_run (id, agent_id, skill) VALUES ($1, $2, $3)", [runId, s.run.agent, s.run.skill]);
    await c.query("COMMIT");
    return true;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}
