// A sign-in from the Hub's page (second-brain#626), on the runtime's side of Hop 2 (docs/v2/contract.md, "Sign-in requests").
//
// Cloud sends a `signin_request` item: `start` (the Hub page opens: give the address of the provider's sign-in) and then `code` (the person pastes the code the provider
// shows). runtime-api makes a work item for the worker (`auth_start`, `auth_code`), and when the worker has answered it sends the answer to Cloud once
// (`POST /v1/runtime/signin/:requestId`). Cloud keeps nothing.
//
// START AND CODE MEET. The pending login (the harness waiting for the code) lives in the worker process that ran `auth_start`. So an `auth_code` is pinned to that worker
// (`payload.pinWorker`, honoured by `claimWork`), and it is accepted only for a flow that this pool started, for the same agent and the same person, in the last 15 minutes. A
// worker that is gone leaves the item to another worker after 30 s; that one finds no pending login and says so in words.
//
// THE CODE IS NEVER IN A DATABASE. It is held in memory here by work id for two minutes, joined to the claim of its work item only (the way a job's MCP header values are), and
// forgotten when the item has an answer. It is in no row, no log, no event. The memory is of THIS process: this assumes one runtime-api process (see "One cloud-api process").
import type { Pool } from "pg";
import { agentIsServed } from "../db/agents";
import type { CloudClient } from "./client";

export const FLOW_TTL_MS = 15 * 60_000;
const CODE_TTL_MS = 2 * 60_000;

/** The codes that wait for their claim, in memory only. */
export class SignInCodes {
  private m = new Map<string, { code: string; until: number }>();
  remember(workId: string, code: string, now: number = Date.now()): void {
    for (const [k, v] of this.m) if (v.until < now) this.m.delete(k);
    this.m.set(workId, { code, until: now + CODE_TTL_MS });
  }
  get(workId: string, now: number = Date.now()): string | undefined {
    const v = this.m.get(workId);
    return v && v.until >= now ? v.code : undefined;
  }
  forget(workId: string): void {
    this.m.delete(workId);
  }
  get size(): number {
    return this.m.size;
  }
}
export const signInCodes = new SignInCodes();

type Item = { id: string; kind: string; agentId: string | null; payload: Record<string, unknown> };
export type SignInAnswer = { ok: boolean; flowId?: string; url?: string; reason?: string };

const text = (v: unknown, max: number): string => (typeof v === "string" && v.length <= max ? v : "");

/** Stores one `signin_request`. Always true when it has someone to answer: a request that cannot be done is answered in words, never dropped silently. */
export async function applySignInRequest(db: Pool, poolId: string, item: Item, answer: (requestId: string, a: SignInAnswer) => Promise<unknown>, codes: SignInCodes = signInCodes): Promise<boolean> {
  const p = item.payload ?? {};
  const requestId = text(p.requestId, 200);
  if (!requestId) return true; // nobody to answer
  const flowId = text(p.flowId, 100);
  const op = p.op;
  const user = text(p.user, 200) || undefined;
  const speaker = text(p.speaker, 200) || user || "hub";
  const agent = item.agentId ?? "";
  const refuse = (reason: string) => answer(requestId, { ok: false, flowId, reason }).then(() => true);
  // The agent is the item's own: the payload may repeat it, and one that names ANOTHER agent is refused.
  if (typeof p.agent === "string" && p.agent && p.agent !== agent) return refuse("this request names another agent than it was sent for");
  if (!agent || !flowId || (op !== "start" && op !== "code")) return refuse("this sign-in request is not complete");
  if (!(await agentIsServed(db, poolId, agent))) return refuse("this agent is not served here");
  const id = `signin-${requestId}`;
  const payload = { requestId, flowId, agent, ...(user ? { user } : {}), speaker };
  if (op === "start") {
    await db.query("INSERT INTO work (id, kind, pool_id, payload) VALUES ($1, 'auth_start', $2, $3) ON CONFLICT (id) DO NOTHING", [id, poolId, JSON.stringify(payload)]);
    return true;
  }
  const code = typeof p.code === "string" && p.code.trim() && p.code.length <= 4000 ? p.code : "";
  if (!code) return refuse("no code was given");
  // The sign-in this code belongs to: started by THIS pool, for the same agent and the same person, answered ok, not older than 15 minutes.
  const start = (
    await db.query(
      `SELECT payload->>'worker' AS worker FROM work
        WHERE pool_id = $1 AND kind = 'auth_start' AND payload->>'flowId' = $2 AND payload->>'agent' = $3 AND COALESCE(payload->>'user', '') = $4
          AND state = 'done' AND result->>'ok' = 'true' AND ended_at > now() - make_interval(secs => $5)
        ORDER BY ended_at DESC LIMIT 1`,
      [poolId, flowId, agent, user ?? "", FLOW_TTL_MS / 1000],
    )
  ).rows[0] as { worker: string | null } | undefined;
  if (!start) return refuse("this sign-in has expired or was not started for this agent and person: start again");
  codes.remember(id, code);
  const r = await db.query("INSERT INTO work (id, kind, pool_id, payload) VALUES ($1, 'auth_code', $2, $3) ON CONFLICT (id) DO NOTHING", [id, poolId, JSON.stringify({ ...payload, ...(start.worker ? { pinWorker: start.worker } : {}) })]);
  if (!r.rowCount) codes.forget(id); // the same request again: the first one is the one that runs
  return true;
}

/** Sends the answer of each finished sign-in item to Cloud, once. A failed or cancelled item is answered in words, so a Hub page is never left waiting. */
export async function pushSignInAnswers(db: Pool, poolId: string, client: Pick<CloudClient, "signIn">, codes: SignInCodes = signInCodes): Promise<number> {
  const rows = (
    await db.query(
      `SELECT id, state, result, payload FROM work
        WHERE pool_id = $1 AND kind IN ('auth_start', 'auth_code') AND state IN ('done', 'failed', 'cancelled') AND payload->>'answered' IS NULL AND ended_at > now() - interval '10 minutes'
        ORDER BY ended_at LIMIT 50`,
      [poolId],
    )
  ).rows as { id: string; state: string; result: SignInAnswer | null; payload: { requestId: string; flowId: string } }[];
  let n = 0;
  for (const w of rows) {
    const body: SignInAnswer = w.state === "done" && w.result && typeof w.result === "object" ? { ...w.result } : { ok: false, reason: "the runtime could not run this sign-in step" };
    await client.signIn(w.payload.requestId, { ...body, flowId: w.payload.flowId });
    await db.query("UPDATE work SET payload = payload || '{\"answered\":true}'::jsonb WHERE id = $1", [w.id]);
    codes.forget(w.id);
    n++;
  }
  return n;
}
