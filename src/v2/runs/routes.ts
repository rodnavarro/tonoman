// The runs and their traces. A run is one work item. Its trace is the `run_event` rows that the worker posted.
//   GET /v1/runs?limit=50&before=<ISO time>&state=&kind=&agent=   newest first
//   GET /v1/runs/:id                                              the run and its events
// Auth: the pool's app token. A pool sees only its own runs. Traces stay in this database.
import type { Pool } from "pg";
import type { Route, Reply } from "../api/server";
import { STATE, errorOf } from "../jobs/routes";

const err = (status: number, code: string, message: string): Reply => ({ status, body: { error: { code, message } } });

interface RunRow {
  id: string;
  kind: string;
  state: string;
  attempts: number;
  created_at: Date;
  started_at: Date | null;
  ended_at: Date | null;
  usage: unknown;
  error: string | null;
  payload: { model?: string } | null;
  job_id: string | null;
  agent_id: string | null;
}

const SELECT = `SELECT w.id, w.kind, w.state, w.attempts, w.created_at, w.started_at, w.ended_at, w.usage, w.error, w.payload,
  j.id AS job_id, coalesce(j.agent_id, w.payload->>'agent') AS agent_id FROM work w LEFT JOIN job j ON w.kind = 'job' AND j.work_id = w.id`;

/** PURE: a run as the API shows it. */
export function runView(r: RunRow): Record<string, unknown> {
  const state = STATE[r.state] ?? r.state;
  const u = (r.usage ?? {}) as Record<string, number>;
  const out: Record<string, unknown> = {
    id: r.id,
    kind: r.kind,
    agent: r.agent_id,
    jobId: r.job_id,
    state,
    attempts: r.attempts,
    model: r.payload?.model ?? null,
    createdAt: r.created_at.toISOString(),
    startedAt: r.started_at ? r.started_at.toISOString() : null,
    endedAt: r.ended_at ? r.ended_at.toISOString() : null,
    tokens: r.usage ? { input: u.inputTokens ?? 0, output: u.outputTokens ?? 0, cacheRead: u.cacheReadTokens ?? 0, cacheWrite: u.cacheWriteTokens ?? 0 } : null,
    costUsd: r.usage ? u.costUsd ?? 0 : null,
  };
  const error = errorOf(state, r.error);
  if (error) out.error = error;
  return out;
}

export function createRunRoutes(db: Pool): Route {
  return async (req, ctx) => {
    const p = ctx.url.pathname;
    if (req.method !== "GET" || !p.startsWith("/v1/runs")) return null;
    if (ctx.credential !== "app") return err(401, "unauthorized", "send the pool's app token");

    if (p === "/v1/runs") {
      const q = ctx.url.searchParams;
      const limit = Math.min(200, Math.max(1, Number(q.get("limit")) || 50));
      const before = q.get("before");
      if (before && Number.isNaN(Date.parse(before))) return err(400, "bad_request", "before must be an ISO time");
      const stateName = q.get("state");
      const dbStates = stateName ? Object.entries(STATE).filter(([, v]) => v === stateName).map(([k]) => k) : null;
      const r = await db.query(
        `${SELECT} WHERE w.pool_id = $1
           AND ($2::timestamptz IS NULL OR w.created_at < $2)
           AND ($3::text[] IS NULL OR w.state = ANY($3))
           AND ($4::text IS NULL OR w.kind = $4)
           AND ($5::text IS NULL OR coalesce(j.agent_id, w.payload->>'agent') = $5)
         ORDER BY w.created_at DESC, w.id LIMIT $6`,
        [ctx.poolId, before, dbStates, q.get("kind"), q.get("agent"), limit],
      );
      const runs = r.rows.map(runView);
      return { status: 200, body: { runs, next: runs.length === limit ? (runs[runs.length - 1] as { createdAt: string }).createdAt : null } };
    }

    const m = /^\/v1\/runs\/([^/]+)$/.exec(p);
    if (!m) return null;
    const r = await db.query(`${SELECT} WHERE w.id = $1 AND w.pool_id = $2`, [m[1], ctx.poolId]);
    if (!r.rows[0]) return err(404, "not_found", "no such run");
    const ev = await db.query("SELECT seq, at, kind, body FROM run_event WHERE work_id = $1 ORDER BY seq", [m[1]]);
    return { status: 200, body: { ...runView(r.rows[0]), events: ev.rows.map((e) => ({ seq: e.seq, at: e.at.toISOString(), kind: e.kind, body: e.body })) } };
  };
}
