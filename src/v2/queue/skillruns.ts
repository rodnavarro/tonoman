// Starting a run of a Skill as its own `skill_run` work item (the v2 home of Temporal's `startChild`).
// A run has a workflow id, as in v1: `skill:<agent>:<user>:<item>`. Starting a run whose id is still
// queued or running changes nothing and answers "already started". Once it has ended, the same id may
// start again, and the Skill's own guard (`skillGate`) decides whether it should.
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";

export interface SkillRunStart {
  poolId: string;
  workflowId: string;
  /** The v1 `RunSkillInput` of the run. It may hold an `idempotencyKey` (agent, skill, person, tick): the same key is never enqueued twice. */
  run: { agent: string; skill: string } & Record<string, unknown>;
  /** The work item of the run that starts this one, if a run does. The depth is worked out from it here. */
  parent?: string;
}

/** A start that is refused by a guard, with a code the API answers. */
export class SkillRunRefused extends Error {
  constructor(readonly code: "too_deep" | "too_many" | "bad_parent", message: string) {
    super(message);
    this.name = "SkillRunRefused";
  }
}

/** A run started by a run started by a run (depth 0, 1, 2) is the most a pool allows: past that, something loops. */
export const MAX_RUN_DEPTH = 2;
/** The runs of one skill of one agent that are not final (queued or running), at most. */
export const MAX_OPEN_RUNS = 50;
const refusedBefore = new Set<string>();

/** The person a run is for, at the top of its work item (where runtime-api reads it for the turn token): a string of a sane length (a chat id, or a Hub account uuid). Anything else: no person. */
function personOf(run: Record<string, unknown>): { user?: string } {
  return typeof run.user === "string" && run.user.length > 0 && run.user.length <= 200 ? { user: run.user } : {};
}

/** The body a started run executes: the run of one recording (`run-skill`), or the poll of ONE person (`plaud-poll`, started by the tick of a per-person agent). No other name can be asked for. */
function bodyOf(run: Record<string, unknown>): "run-skill" | "plaud-poll" {
  return run.body === "plaud-poll" ? "plaud-poll" : "run-skill";
}

/** PURE: the payload of the work item that a started run becomes. `input` IS the run: a body reads its own input at the top of the run (`person`, `notify`, `agent`), so a run that holds its input one level down would hand the body nothing. */
export function skillRunPayload(s: SkillRunStart, runId: string, depth = 0): Record<string, unknown> {
  const key = typeof s.run.idempotencyKey === "string" && s.run.idempotencyKey.length > 0 && s.run.idempotencyKey.length <= 300 ? { idempotencyKey: s.run.idempotencyKey } : {};
  return { body: bodyOf(s.run), workflowId: s.workflowId, agent: s.run.agent, skill: s.run.skill, skillRun: runId, input: s.run, depth, ...(s.parent ? { parent: s.parent } : {}), ...key, ...personOf(s.run) };
}

/** Returns false when a run with this workflow id is already queued or running. */
export async function startSkillRun(db: Pool, s: SkillRunStart): Promise<boolean> {
  const c = await db.connect();
  try {
    await c.query("BEGIN");
    const runId = randomUUID();
    // (a) The depth is the parent's plus one, read from the parent's own item in THIS pool. A parent that is not there is refused: it would be taken for depth 0.
    let depth = 0;
    if (s.parent) {
      const par = await c.query("SELECT payload FROM work WHERE id = $1 AND pool_id = $2 AND kind = 'skill_run'", [s.parent, s.poolId]);
      if (!par.rowCount) throw new SkillRunRefused("bad_parent", "the parent of this run is not a skill run of this pool");
      depth = Number((par.rows[0].payload as { depth?: unknown }).depth ?? 0) + 1;
      if (depth > MAX_RUN_DEPTH) throw new SkillRunRefused("too_deep", `a skill run may start runs ${MAX_RUN_DEPTH} levels deep at most`);
    }
    const payload = skillRunPayload(s, runId, depth);
    // (b) One idempotency key, one run, whatever the state of the first (two workers at once wait for each other on the key).
    if (payload.idempotencyKey) {
      await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`${s.poolId}|${String(payload.idempotencyKey)}`]);
      const seen = await c.query("SELECT 1 FROM work WHERE pool_id = $1 AND kind = 'skill_run' AND payload->>'idempotencyKey' = $2 LIMIT 1", [s.poolId, payload.idempotencyKey]);
      if (seen.rowCount) {
        await c.query("ROLLBACK");
        return false;
      }
    }
    // (c) At most MAX_OPEN_RUNS runs of one skill of one agent that are not final. The count and the insert are one step for one (pool, agent, skill): without the lock, 120 starts at once let 52 in.
    await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`skillruns|${s.poolId}|${String(s.run.agent)}|${String(s.run.skill)}`]);
    const open = await c.query("SELECT count(*)::int AS n FROM work WHERE pool_id = $1 AND kind = 'skill_run' AND state IN ('queued','running') AND payload->>'agent' = $2 AND payload->>'skill' = $3", [s.poolId, s.run.agent, s.run.skill]);
    const capKey = `${s.poolId}:${s.run.agent}:${s.run.skill}`;
    if ((open.rows[0].n as number) >= MAX_OPEN_RUNS) {
      if (!refusedBefore.has(capKey)) {
        refusedBefore.add(capKey);
        console.error(`runtime-api: too many open runs of ${String(s.run.skill)} for agent ${String(s.run.agent)} (${MAX_OPEN_RUNS}): new starts are refused until some end`);
      }
      throw new SkillRunRefused("too_many", `this agent already has ${MAX_OPEN_RUNS} open runs of this skill`);
    }
    const ins = await c.query(
      `INSERT INTO work (id, kind, pool_id, ref_id, payload) VALUES ($1, 'skill_run', $2, $3, $4)
       ON CONFLICT (pool_id, (payload->>'workflowId')) WHERE kind = 'skill_run' AND state IN ('queued','running') AND payload->>'workflowId' IS NOT NULL DO NOTHING`,
      [randomUUID(), s.poolId, runId, JSON.stringify(payload)],
    );
    if (!ins.rowCount) {
      await c.query("ROLLBACK");
      return false;
    }
    await c.query("INSERT INTO skill_run (id, agent_id, skill) VALUES ($1, $2, $3)", [runId, s.run.agent, s.run.skill]);
    await c.query("COMMIT");
    refusedBefore.delete(capKey);
    return true;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}
