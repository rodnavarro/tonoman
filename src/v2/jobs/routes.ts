// Jobs an app starts and waits for (docs/v2/contract.md, "Jobs an app starts and waits for").
// POST /v1/jobs, GET /v1/jobs/:id?wait=30, POST /v1/jobs/:id/cancel. Auth: the pool's app token.
import { createHash, randomUUID } from "node:crypto";
import { agentConfigForJobs } from "../db/agents";
import Ajv2020 from "ajv/dist/2020";
import type { Pool } from "pg";
import { parseWait, type Route, type Reply } from "../api/server";
import { cancelWork } from "../queue/work";

const LIMITS = { input: 256 * 1024, resultSchema: 32 * 1024, instructions: 16 * 1024 };
export const DEFAULT_TIMEOUT_SECONDS = 300;
export const MAX_TIMEOUT_SECONDS = 900;
export const KEEP_DAYS = 7;

const err = (status: number, code: string, message: string): Reply => ({ status, body: { error: { code, message } } });
const bytes = (v: unknown): number => Buffer.byteLength(JSON.stringify(v) ?? "");
const ajv = new Ajv2020({ strict: false });

/** PURE: the text a job's harness gets. */
export function buildPrompt(o: { agentInstructions: string; instructions?: string; input: unknown; resultSchema: object }): string {
  return [
    o.agentInstructions.trim(),
    o.instructions?.trim() ?? "",
    "INPUT (JSON):",
    JSON.stringify(o.input, null, 2),
    "RESULT SCHEMA (JSON Schema):",
    JSON.stringify(o.resultSchema, null, 2),
    "Answer with one JSON value that matches the result schema. Write only that JSON. Do not add words, notes or a code fence.",
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** The stable form of a request, so the same request has the same hash whatever its key order. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

interface JobRow {
  id: string;
  agent_id: string;
  metadata: unknown;
  created_at: Date;
  w_state: string;
  w_attempts: number;
  w_id: string;
  w_started_at: Date | null;
  w_ended_at: Date | null;
  w_result: unknown;
  w_usage: unknown;
  w_error: string | null;
}

const SELECT = `SELECT j.id, j.agent_id, j.metadata, j.created_at, w.id AS w_id, w.state AS w_state, w.attempts AS w_attempts,
  w.started_at AS w_started_at, w.ended_at AS w_ended_at, w.result AS w_result, w.usage AS w_usage, w.error AS w_error
  FROM job j JOIN work w ON w.id = j.work_id`;

export const STATE: Record<string, string> = { queued: "queued", running: "running", done: "succeeded", failed: "failed", cancelled: "cancelled" };
const ENDED = new Set(["succeeded", "failed", "cancelled"]);

/** PURE: a job as the app sees it. */
export function jobView(r: JobRow): Record<string, unknown> {
  const state = STATE[r.w_state] ?? r.w_state;
  const out: Record<string, unknown> = {
    id: r.id,
    agent: r.agent_id,
    state,
    attempts: r.w_attempts,
    createdAt: r.created_at.toISOString(),
    startedAt: r.w_started_at ? r.w_started_at.toISOString() : null,
    endedAt: r.w_ended_at ? r.w_ended_at.toISOString() : null,
    traceId: r.w_id,
    metadata: r.metadata ?? {},
  };
  if (state === "succeeded") out.result = r.w_result;
  const error = errorOf(state, r.w_error);
  if (error) out.error = error;
  if (r.w_usage) out.usage = r.w_usage;
  return out;
}

/** PURE: the `error` of a failed or cancelled job or run, from the text the worker stored (`code: message`). */
export function errorOf(state: string, stored: string | null): { code: string; message: string } | undefined {
  if (state !== "failed" && state !== "cancelled") return undefined;
  const text = stored ?? (state === "cancelled" ? "cancelled" : "harness_error");
  const m = /^(schema_mismatch|timeout|model_error|harness_error|worker_lost|cancelled)(?:: ([\s\S]*))?$/.exec(text);
  return m ? { code: m[1], message: m[2] || defaultMessage(m[1]) } : { code: "harness_error", message: text };
}

const defaultMessage = (code: string): string =>
  ({ worker_lost: "The worker stopped 3 times while it ran the job.", cancelled: "The job was cancelled.", timeout: "The job ran past its time limit." } as Record<string, string>)[code] ?? code;

async function load(db: Pool, poolId: string, id: string): Promise<JobRow | null> {
  const r = await db.query(`${SELECT} WHERE j.id = $1 AND j.pool_id = $2`, [id, poolId]);
  return r.rows[0] ?? null;
}

export function createJobRoutes(db: Pool): Route {
  return async (req, ctx, res) => {
    const p = ctx.url.pathname;
    if (!p.startsWith("/v1/jobs")) return null;
    if (ctx.credential !== "app") return err(401, "unauthorized", "send the pool's app token");

    if (req.method === "POST" && p === "/v1/jobs") return create(db, ctx.poolId, ctx.body);

    const m = /^\/v1\/jobs\/([^/]+)(\/cancel)?$/.exec(p);
    if (!m) return null;
    const [, id, cancel] = m;
    if (req.method === "POST" && cancel) {
      const row = await load(db, ctx.poolId, id);
      if (!row) return err(404, "not_found", "no such job");
      await cancelWork(db, row.w_id);
      return { status: 200, body: jobView((await load(db, ctx.poolId, id))!) };
    }
    if (req.method === "GET" && !cancel) {
      const wait = parseWait(ctx.url);
      if (wait === null) return err(400, "bad_request", "wait must be a whole number of seconds from 0 to 30");
      const end = Date.now() + wait * 1000;
      let gone = false;
      res.on("close", () => (gone = true));
      for (;;) {
        const row = await load(db, ctx.poolId, id);
        if (!row) return err(404, "not_found", "no such job");
        const view = jobView(row);
        if (ENDED.has(view.state as string) || gone || Date.now() >= end) return { status: 200, body: view };
        await new Promise((r) => setTimeout(r, Math.min(250, end - Date.now())));
      }
    }
    return null;
  };
}

async function create(db: Pool, poolId: string, body: unknown): Promise<Reply> {
  if (!body || typeof body !== "object" || Array.isArray(body)) return err(400, "bad_request", "send a JSON object");
  const b = body as Record<string, unknown>;
  const bad = (m: string) => err(400, "bad_request", m);
  if (typeof b.agent !== "string" || !b.agent) return bad("agent is required");
  if (!("input" in b) || b.input === undefined) return bad("input is required");
  if (!b.resultSchema || typeof b.resultSchema !== "object" || Array.isArray(b.resultSchema)) return bad("resultSchema is required and must be a JSON Schema object");
  const key = b.idempotencyKey;
  if (typeof key !== "string" || key.length < 1 || key.length > 200) return bad("idempotencyKey must be 1 to 200 characters");
  if (b.instructions !== undefined && typeof b.instructions !== "string") return bad("instructions must be text");
  if (b.metadata !== undefined && (typeof b.metadata !== "object" || b.metadata === null || Array.isArray(b.metadata))) return bad("metadata must be an object");
  let timeout = DEFAULT_TIMEOUT_SECONDS;
  if (b.timeoutSeconds !== undefined) {
    if (!Number.isInteger(b.timeoutSeconds) || (b.timeoutSeconds as number) < 1 || (b.timeoutSeconds as number) > MAX_TIMEOUT_SECONDS) return bad(`timeoutSeconds must be a whole number from 1 to ${MAX_TIMEOUT_SECONDS}`);
    timeout = b.timeoutSeconds as number;
  }
  if (bytes(b.input) > LIMITS.input) return err(413, "too_large", "input is larger than 256 KiB");
  if (bytes(b.resultSchema) > LIMITS.resultSchema) return err(413, "too_large", "resultSchema is larger than 32 KiB");
  if (typeof b.instructions === "string" && Buffer.byteLength(b.instructions) > LIMITS.instructions) return err(413, "too_large", "instructions is larger than 16 KiB");
  try {
    ajv.compile(b.resultSchema as object);
  } catch (e) {
    return bad(`resultSchema is not a valid JSON Schema: ${(e as Error).message}`);
  }

  const hash = createHash("sha256").update(canonical({ agent: b.agent, input: b.input, resultSchema: b.resultSchema, instructions: b.instructions ?? null, timeoutSeconds: timeout, metadata: b.metadata ?? null })).digest("hex");

  // The same key and the same request: the same job.
  const existing = await db.query("SELECT id, request_hash FROM job WHERE pool_id = $1 AND idempotency_key = $2", [poolId, key]);
  if (existing.rows[0]) return same(db, poolId, existing.rows[0], hash);

  const agentConfig = await agentConfigForJobs(db, poolId, b.agent);
  if (agentConfig === undefined) return err(404, "unknown_agent", `no agent "${b.agent}" in this pool`);
  const cfg = agentConfig as { instructions?: string; model?: string | null };

  const jobId = randomUUID();
  const workId = randomUUID();
  const payload = {
    prompt: buildPrompt({ agentInstructions: cfg.instructions ?? "", instructions: b.instructions as string | undefined, input: b.input, resultSchema: b.resultSchema as object }),
    resultSchema: b.resultSchema,
    model: cfg.model ?? undefined,
    timeoutSeconds: timeout,
  };
  const c = await db.connect();
  try {
    await c.query("BEGIN");
    // The unique key makes two requests with one key at once safe: the second waits, then sees the first.
    const ins = await c.query(
      "INSERT INTO job (id, pool_id, agent_id, idempotency_key, request_hash, work_id, metadata) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (pool_id, idempotency_key) DO NOTHING",
      [jobId, poolId, b.agent, key, hash, workId, b.metadata === undefined ? null : JSON.stringify(b.metadata)],
    );
    if (ins.rowCount) {
      await c.query("INSERT INTO work (id, kind, pool_id, ref_id, payload) VALUES ($1,'job',$2,$3,$4)", [workId, poolId, jobId, JSON.stringify(payload)]);
    }
    await c.query("COMMIT");
    if (!ins.rowCount) {
      const again = await db.query("SELECT id, request_hash FROM job WHERE pool_id = $1 AND idempotency_key = $2", [poolId, key]);
      return same(db, poolId, again.rows[0], hash);
    }
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
  const row = (await load(db, poolId, jobId))!;
  return { status: 202, body: { id: jobId, state: "queued", createdAt: row.created_at.toISOString() } };
}

async function same(db: Pool, poolId: string, existing: { id: string; request_hash: string }, hash: string): Promise<Reply> {
  if (existing.request_hash !== hash) return err(409, "idempotency_conflict", "this idempotencyKey was used with a different request");
  return { status: 200, body: jobView((await load(db, poolId, existing.id))!) };
}

/** Deletes jobs, their work and their trace events once they are old (the limit is 7 days). */
export async function purgeOldJobs(db: Pool, days = KEEP_DAYS): Promise<number> {
  const r = await db.query(
    `WITH old AS (SELECT j.id, j.work_id FROM job j JOIN work w ON w.id = j.work_id
                  WHERE w.state IN ('done','failed','cancelled') AND w.ended_at < now() - make_interval(days => $1)),
          e AS (DELETE FROM run_event WHERE work_id IN (SELECT work_id FROM old)),
          j AS (DELETE FROM job WHERE id IN (SELECT id FROM old)),
          w AS (DELETE FROM work WHERE id IN (SELECT work_id FROM old))
     SELECT count(*)::int AS n FROM old`,
    [days],
  );
  return r.rows[0].n;
}
