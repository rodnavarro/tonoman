// Stores the calls that the gateway counted (openai.ts for model servers, gateway.ts for Bedrock and Anthropic). A row has the
// shape of a call and nothing of its content.
import type { Pool } from "pg";
import type { CallRecord } from "./openai";
import type { Budget, Spent } from "./budget";

export function recordCalls(db: Pool): (c: CallRecord) => Promise<void> {
  return async (c) => {
    await db.query(
      `INSERT INTO gateway_call (at, work_id, key_name, upstream, model, path, status, bytes_in, bytes_out, ms, usage, agent_id, user_id, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, price_unknown)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
      [
        c.at, c.workId ?? null, c.keyName ?? null, c.upstream, c.model ?? null, c.path, c.status, c.bytesIn, c.bytesOut, c.ms, c.usage ? JSON.stringify(c.usage) : null,
        c.agentId ?? null, c.userId ?? null, c.inputTokens ?? null, c.outputTokens ?? null, c.cacheReadTokens ?? null, c.cacheWriteTokens ?? null,
        c.costUsd ?? null, c.priceUnknown ?? null,
      ],
    );
  };
}

/** Calls are kept for 30 days. */
export async function purgeOldCalls(db: Pool, days = 30): Promise<void> {
  await db.query("DELETE FROM gateway_call WHERE at < now() - make_interval(days => $1)", [days]);
}

/** The agent and the person of a work item: a turn names both, a job names its agent. Another work item names neither. */
export function whoOfWork(db: Pool): (workId: string) => Promise<{ agent?: string; user?: string }> {
  return async (workId) => {
    const r = await db.query("SELECT payload->>'agent' AS agent, payload->>'user' AS usr FROM work WHERE id = $1", [workId]);
    const row = r.rows[0];
    return { agent: row?.agent ?? undefined, user: row?.usr ?? undefined };
  };
}

/** What an agent (and one person of it, when named) spent on model calls (Bedrock, Anthropic) since a time: dollars, and input plus output tokens. */
export function spentSince(db: Pool): (q: { agent: string; user?: string; since: Date }) => Promise<Spent> {
  return async ({ agent, user, since }) => {
    const r = await db.query(
      `SELECT COALESCE(sum(cost_usd), 0)::float8 AS usd, COALESCE(sum(COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0)), 0)::float8 AS tokens,
              count(*) FILTER (WHERE price_unknown)::int AS unpriced
         FROM gateway_call WHERE agent_id = $1 AND at >= $2 AND upstream IN ('bedrock', 'anthropic') AND ($3::text IS NULL OR user_id = $3)`,
      [agent, since, user ?? null],
    );
    return { usd: Number(r.rows[0].usd), tokens: Number(r.rows[0].tokens), unpriced: Number(r.rows[0].unpriced) };
  };
}

/** The budget that the config of an agent names (`config.budget`), or undefined. The config is the runtime's own: a caller cannot write it. */
export function budgetOfAgent(db: Pool): (agent: string) => Promise<Budget | undefined> {
  return async (agent) => {
    const r = await db.query("SELECT config->'budget' AS budget FROM agent WHERE id = $1", [agent]);
    return (r.rows[0]?.budget as Budget | null | undefined) ?? undefined;
  };
}
