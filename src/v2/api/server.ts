// runtime-api: the HTTP server of `tonoman api`. Node `http`, no framework.
// This file has /healthz and the hop 1 routes (worker <-> runtime-api) of docs/v2/contract.md.
// Other lanes add routes through `extraRoutes`.
import * as http from "node:http";
import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { issueToken } from "../gateway/gateway";
import { turnRouteOf } from "../gateway/route";
import { signInCodes } from "../cloud/signin";
import { unseal } from "../cloud/seal";
import { indexFromResult, MAX_REFRESH_ROUNDS, type IndexBody } from "../cloud/vaultindex";
import { mintTurnToken, TURN_TIMEOUT_SECONDS, TURN_TOKEN_GRACE_SECONDS } from "../turntoken";
import { claimNext, endTurn, enqueueMessage, ConversationIdTaken } from "../queue/conversation";
import { startSkillRun, SkillRunRefused } from "../queue/skillruns";
import { openRecord, closeRecord, readRecord, RecordRejected, type RecordKey } from "../queue/skillrecord";
import { replaceSchedules, ScheduleIdTaken } from "../queue/schedules";
import { agentIsServed } from "../db/agents";
import { endSkillRun } from "../queue/schedules";
import { releaseWork, heartbeatWork, finishWork, getWork } from "../queue/work";
import { rosterAgents, rosterVersion } from "../db/agents";
import { noteEventsWritten } from "../cloud/pushwake";
import { rosterTag } from "../worker/rosterrow";
import type { McpHttpServer } from "../mcpservers";
import { withTurnMcp } from "./turnmcp";
import { MAX_LOGIN_BYTES, PERSON } from "../cloud/logins";
import { CloudError } from "../cloud/client";

/** A vault refresh ended: publish its index (checked: the vault of the item, small, the index's own fields), and queue the vault again when the refresh got only part of the way. */
async function finishVaultRefresh(db: Pool, opts: ApiOptions, poolId: string, w: { id: string; payload: unknown }, b: { state?: string; result?: unknown }): Promise<void> {
  if (b.state !== "done") return;
  const claimed = w.payload as { vault?: string; agent?: string; user?: string; round?: number };
  if (!claimed.vault) return;
  const { body, again } = indexFromResult(claimed.vault, b.result);
  if (body && opts.vaultIndex) await opts.vaultIndex.publish(poolId, claimed.vault, body);
  const round = (claimed.round ?? 0) + 1;
  if (again && claimed.agent && round <= MAX_REFRESH_ROUNDS) {
    await db.query(
      `INSERT INTO work (id, kind, pool_id, payload)
       SELECT $1, 'vault_refresh', $2, $3
        WHERE NOT EXISTS (SELECT 1 FROM work WHERE pool_id = $2 AND kind = 'vault_refresh' AND state = 'queued' AND payload->>'vault' = $4)
       ON CONFLICT (id) DO NOTHING`,
      [`vr-${w.id}-again`, poolId, JSON.stringify({ vault: claimed.vault, agent: claimed.agent, ...(claimed.user ? { user: claimed.user } : {}), round }), claimed.vault],
    );
  }
}

/** The servers of a job with their headers, unsealed. A job whose secret is gone (it ended) has no headers: the server then refuses the call. Never throws, never logs. */
async function withHeaders(db: Pool, workId: string, servers: { name: string; url: string }[], sealKey: string): Promise<{ name: string; url: string; headers: Record<string, string> }[]> {
  try {
    const row = (await db.query("SELECT s.sealed FROM job_secret s JOIN work w ON w.ref_id = s.job_id WHERE w.id = $1", [workId])).rows[0];
    const byName = row ? (JSON.parse(unseal(row.sealed as Buffer, sealKey)) as Record<string, Record<string, string>>) : {};
    return servers.map((s) => ({ ...s, headers: byName[s.name] ?? {} }));
  } catch {
    return servers.map((s) => ({ ...s, headers: {} }));
  }
}

/** The `wait` of a long poll: a whole number of seconds from 0 to 30, 0 when there is none. `null` for anything else. */
export function parseWait(url: URL): number | null {
  const v = url.searchParams.get("wait");
  if (v === null) return 0;
  if (!/^\d{1,2}$/.test(v)) return null;
  const n = Number(v);
  return n >= 0 && n <= 30 ? n : null;
}

export const hashToken = (t: string): string => createHash("sha256").update(t).digest("hex");

export interface Ctx {
  db: Pool;
  poolId: string; // the pool the bearer token names
  /** Which credential the token is: a pool's worker token (hop 1) or its app token (/v1/jobs). */
  credential: "worker" | "app";
  workerId: string | null; // from the x-worker-id header
  url: URL;
  body: unknown;
}
export interface Reply {
  status: number;
  body?: unknown;
}
/** A route handler. Return null for "not mine" so the next one can try. */
export type Route = (req: http.IncomingMessage, ctx: Ctx, res: http.ServerResponse) => Promise<Reply | null>;

export interface ApiOptions {
  db: Pool;
  /** Routes of other lanes (jobs, runs). They run after the hop 1 routes, with the worker token's pool. */
  extraRoutes?: Route[];
  /** The inference gateway handler (src/v2/gateway). It answers /v1/llm/* with its own token check. */
  gateway?: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<boolean>;
  /** The pool's turn key (64 hex characters). With it, a claimed turn or skill run carries a turn token (turntoken.ts). Without it, none. */
  turnKey?: string;
  /** The turn key and Cloud pool id that enrolment stored for each pool (cloud/turnkeys.ts). `turnKey` above is only for a pool that has no stored key. */
  turnKeys?: { of(poolId: string): Promise<{ key: string; pool: string } | undefined> };
  /** Cloud's API base, sent with a turn token so the harness knows where to call (`TONOMAN_API_URL`). */
  cloudApiUrl?: string;
  /** Tells Cloud that a turn or a skill run has ended (cloud/turnend.ts). */
  turnEnds?: { end(poolId: string, workId: string): Promise<void> };
  /** Sends the index of a vault that a refresh worked out to Cloud, with the pool credential (cloud/vaultindex.ts). */
  vaultIndex?: { publish(poolId: string, vault: string, body: IndexBody): Promise<void> };
  /** Resolves the `registry:` refs of the pool's Cloud agents, for the roster (cloud/refs.ts). Without it, the roster has no values. */
  registryRefs?: { resolve(poolId: string, rows: { id: string; source?: string; config: unknown }[]): Promise<Map<string, { botToken?: string; appToken?: string }>> };
  /** The runtime's seal key. With it, a claimed job that brings MCP servers carries their headers (unsealed for that claim only). */
  sealKey?: string;
  /** The operator's http host list for job MCP servers (`TONOMAN_JOB_MCP_ALLOWED_HOSTS`). A claimed job with servers carries it, so the worker applies the same rule. */
  mcpAllowedHosts?: string[];
  /** The MCP servers of agents' turns (`turnMcpServers` of the config, with their header values): they join the claim of that agent's turn only (turnmcp.ts). */
  turnMcpServers?: Map<string, McpHttpServer[]>;
  /** Agents' Claude logins kept sealed in Cloud (cloud/logins.ts): the worker's `GET`/`PUT /v1/logins/:agent`. Absent: a runtime with no Cloud keeps none. */
  logins?: {
    get(poolId: string, agent: string, person?: string): Promise<string | null>;
    put(poolId: string, agent: string, person: string | undefined, value: string): Promise<boolean>;
    /** The login gate's outcome for an agent of this pool, told to Cloud (`POST /v1/auth-state/:agent`). */
    authState?(poolId: string, agent: string, state: string, provider: string, person?: string): Promise<boolean>;
    /** A platform failure of one of the agent's turns, told to Cloud (`POST /v1/alerts/:agent`, second-brain#699). */
    alert?(poolId: string, agent: string, alert: { cause: string; tool: string; detail: string }): Promise<boolean>;
  };
  /** The agents whose turns get ONLY their turn servers (`only` in `turnMcpServers`): their claim says `mcpOnly`. */
  turnMcpOnly?: ReadonlySet<string>;
  /** The servers of each agent that opted in to the caller identity (`callerIdentity` in `turnMcpServers`): their names go in the claim, never a value (Cloud #574). */
  turnMcpCallerIdentity?: ReadonlyMap<string, string[]>;
  /** Signs the gateway token that a claimed work item carries. Without it, no token is added. */
  gatewaySecret?: string;
  /** The model the gateway forwards by default (TONOMAN_DEFAULT_MODEL). A turn item carries it: the agent's own model may be an alias. */
  defaultModel?: string;
  /** How long a new claim holds an item before the first heartbeat (default `CLAIM_LEASE_SECONDS`). For tests. */
  claimLeaseSeconds?: number;
}

const MAX_BODY = 2 * 1024 * 1024;
const json = (status: number, body?: unknown): Reply => ({ status, body });
const err = (status: number, code: string, message: string): Reply => json(status, { error: { code, message } });

async function readBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    n += (c as Buffer).length;
    if (n > MAX_BODY) throw Object.assign(new Error("too large"), { status: 413 });
    chunks.push(c as Buffer);
  }
  if (!n) return undefined;
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw Object.assign(new Error("bad json"), { status: 400 });
  }
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((r) => {
    const t = setTimeout(r, ms);
    signal.addEventListener("abort", () => { clearTimeout(t); r(); }, { once: true });
  });

export function createApi(opts: ApiOptions): http.Server {
  const { db } = opts;

  async function whoseToken(req: http.IncomingMessage): Promise<{ poolId: string; credential: "worker" | "app" } | null> {
    const m = /^Bearer (.+)$/.exec(req.headers.authorization ?? "");
    if (!m) return null;
    const h = hashToken(m[1]);
    const r = await db.query("SELECT id, token_hash FROM pool WHERE token_hash = $1 OR app_token_hash = $1", [h]);
    const row = r.rows[0];
    return row ? { poolId: row.id, credential: row.token_hash === h ? "worker" : "app" } : null;
  }

  const hop1: Route = async (req, ctx, res) => {
    const { url, poolId, workerId, body } = ctx;
    if (ctx.credential !== "worker") return null;
    const p = url.pathname;
    const method = req.method;

    if (method === "POST" && p === "/v1/workers/hello") {
      const b = (body ?? {}) as { version?: string; slots?: number };
      const id = randomUUID();
      await db.query("INSERT INTO worker (id, pool_id, version, slots) VALUES ($1,$2,$3,$4)", [id, poolId, b.version ?? null, Math.max(1, Number(b.slots) || 1)]);
      return json(200, { workerId: id, rosterVersion: await rosterVersion(db, poolId) });
    }

    if (method === "GET" && p === "/v1/work") {
      if (!workerId) return err(400, "worker_id_required", "send the x-worker-id header from hello");
      const wait = parseWait(url);
      if (wait === null) return err(400, "bad_request", "wait must be a whole number of seconds from 0 to 30");
      const end = Date.now() + wait * 1000;
      const ac = new AbortController();
      // The response closes when the client goes away. (The request closes as soon as its body is read.)
      res.on("close", () => ac.abort());
      for (;;) {
        await db.query("UPDATE worker SET last_seen_at = now() WHERE id = $1", [workerId]);
        const w = await claimNext(db, { poolId, workerId, claimLeaseSeconds: opts.claimLeaseSeconds });
        if (w && (ac.signal.aborted || res.destroyed || res.socket?.destroyed)) {
          // The worker went away while we claimed. Nobody will run this item, so give it back.
          await releaseWork(db, w.id, workerId);
          return json(204);
        }
        if (w) {
          const forTurn = w.kind === "turn" && opts.defaultModel ? { model: opts.defaultModel } : {};
          let payload = opts.gatewaySecret ? { ...forTurn, ...(w.payload as object), gatewayToken: issueToken(opts.gatewaySecret, w.id) } : w.payload;
          // A job that brings MCP servers: its headers were sealed apart. They join this claim only (never the work row, never a log), and a claim again gets them again.
          if (w.kind === "job" && opts.sealKey && (w.payload as { mcpServers?: unknown[] }).mcpServers?.length) {
            payload = { ...(payload as object), ...(opts.mcpAllowedHosts?.length ? { mcpAllowedHosts: opts.mcpAllowedHosts } : {}), mcpServers: await withHeaders(db, w.id, (w.payload as { mcpServers: { name: string; url: string }[] }).mcpServers, opts.sealKey) };
          }
          // The operator's MCP servers of this agent's turns: in this claim only, like a job's (never the work row, never a log).
          payload = withTurnMcp(w.kind, payload, opts.turnMcpServers, opts.mcpAllowedHosts, opts.turnMcpOnly, opts.turnMcpCallerIdentity);
          // How this agent thinks (Cloud's inference route): the worker picks the gateway family and the model from it. Never a key: the gateway reads those.
          if (w.kind === "turn") {
            const r = await turnRouteOf(db, w.id);
            if (r.route) payload = { ...(payload as object), route: r.route, ...(r.model ? { model: r.model } : {}), ...(r.routeProblem ? { routeProblem: r.routeProblem } : {}) };
            if (r.signInUrl) payload = { ...(payload as object), signInUrl: r.signInUrl };
          }
          // The code of a sign-in from the Hub's page: in this claim only, from memory; never the work row, never a log (cloud/signin.ts).
          if (w.kind === "auth_code") {
            const code = signInCodes.get(w.id);
            if (code) payload = { ...(payload as object), code };
          }
          // A turn or a skill run shows Cloud's API a token for this one work item, this agent and this person (turntoken.ts). Nothing is stored for it.
          const stored = await opts.turnKeys?.of(poolId);
          const signKey = stored?.key ?? opts.turnKey; // the key of the enrolment wins: a stale environment key cannot break a re-enrolled runtime
          if (signKey && (w.kind === "turn" || w.kind === "skill_run" || w.kind === "vault_refresh")) {
            const p = w.payload as { agent?: string; agentId?: string; user?: string };
            const agent = p.agent ?? p.agentId;
            if (agent) {
              const iat = Math.floor(Date.now() / 1000);
              const turnToken = mintTurnToken(signKey, { pool: stored?.pool ?? poolId, agent, user: p.user || "-", turn: w.id, iat, exp: iat + TURN_TIMEOUT_SECONDS + TURN_TOKEN_GRACE_SECONDS });
              payload = { ...(payload as object), turnToken, ...(opts.cloudApiUrl ? { cloudApiUrl: opts.cloudApiUrl } : {}) };
            }
          }
          return json(200, { id: w.id, kind: w.kind, attempt: w.attempt, lease_until: w.leaseUntil, payload });
        }
        if (ac.signal.aborted || res.destroyed || Date.now() >= end) return json(204);
        await sleep(Math.min(250, end - Date.now()), ac.signal);
      }
    }

    const m = /^\/v1\/work\/([^/]+)\/(heartbeat|events|result)$/.exec(p);
    if (method === "POST" && m) {
      if (!workerId) return err(400, "worker_id_required", "send the x-worker-id header from hello");
      const [, id, what] = m;
      const w = await getWork(db, id);
      if (!w || w.poolId !== poolId) return err(404, "not_found", "no such work item");
      if (what === "heartbeat") {
        const r = await heartbeatWork(db, id, workerId);
        return r ? json(200, r) : err(409, "lease_lost", "this worker no longer owns the item");
      }
      if (what === "events") {
        const evs = Array.isArray(body) ? (body as { seq: number; kind: string; body?: unknown }[]) : null;
        if (!evs) return err(400, "bad_request", "send an array of events");
        for (const e of evs) {
          await db.query("INSERT INTO run_event (work_id, seq, kind, body) VALUES ($1,$2,$3,$4) ON CONFLICT (work_id, seq) DO NOTHING", [id, e.seq, e.kind, JSON.stringify(e.body ?? {})]);
        }
        if (evs.length) noteEventsWritten(); // the Cloud link sends the events of a Hub chat now, not after its long poll
        const r = await heartbeatWork(db, id, workerId);
        return r ? json(200, r) : err(409, "lease_lost", "this worker no longer owns the item");
      }
      const b = (body ?? {}) as { state?: string; result?: unknown; error?: string; usage?: unknown };
      if (b.state !== "done" && b.state !== "cancelled" && b.state !== "failed") return err(400, "bad_request", "state must be done, cancelled or failed");
      const ok = await finishWork(db, id, workerId, { state: b.state, result: b.result, usage: b.usage, error: b.error });
      if (ok && w.kind === "skill_run") await endSkillRun(db, id, b.state);
      if (ok && w.kind === "job") await db.query("DELETE FROM job_secret WHERE job_id = $1", [w.refId]); // the job is over: its sealed headers go
      if (ok && w.kind === "turn") await endTurn(db, id, { state: b.state, partial: (b as { partial?: string }).partial, error: b.error });
      if (ok && w.kind === "vault_refresh") await finishVaultRefresh(db, opts, poolId, w, b);
      if (ok && (w.kind === "turn" || w.kind === "skill_run" || w.kind === "vault_refresh")) void opts.turnEnds?.end(poolId, id);
      return ok ? json(200, { ok: true }) : err(409, "lease_lost", "this worker no longer owns the item");
    }

    if (method === "POST" && p === "/v1/messages") {
      const b = (body ?? {}) as Record<string, unknown>;
      const str = (k: string): string | undefined => (typeof b[k] === "string" && b[k] ? (b[k] as string) : undefined);
      const agent = str("agent"), conversation = str("conversation"), channel = str("channel");
      if (!agent || !conversation || !channel || typeof b.text !== "string") return err(400, "bad_request", "agent, conversation, channel and text are required");
      if (!(await agentIsServed(db, poolId, agent))) return err(404, "unknown_agent", `no agent "${agent}" in this pool`);
      const list = (v: unknown): string[] | undefined => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : undefined);
      try {
        const r = await enqueueMessage(db, {
          conversationId: conversation, agentId: agent, poolId, channel, userId: str("user"), text: b.text,
          media: list(b.media), fromSystem: b.fromSystem === true, drewOn: list(b.drewOn),
        });
        return json(202, r);
      } catch (e) {
        if (e instanceof ConversationIdTaken) return err(409, "conversation_id_taken", e.message);
        throw e;
      }
    }

    if (method === "POST" && p === "/v1/skill-runs") {
      const b = (body ?? {}) as { workflowId?: unknown; parent?: unknown; run?: { agent?: unknown; skill?: unknown } };
      if (typeof b.workflowId !== "string" || !b.workflowId || !b.run || typeof b.run.agent !== "string" || typeof b.run.skill !== "string") return err(400, "bad_request", "workflowId and run {agent, skill, ...} are required");
      if (!(await agentIsServed(db, poolId, b.run.agent))) return err(404, "unknown_agent", `no agent "${b.run.agent}" in this pool`);
      if (b.parent !== undefined && (typeof b.parent !== "string" || !b.parent || b.parent.length > 200)) return err(400, "bad_request", "parent must be the id of the work item that starts this run");
      let started: boolean;
      try {
        started = await startSkillRun(db, { poolId, workflowId: b.workflowId, run: b.run as { agent: string; skill: string }, ...(b.parent ? { parent: b.parent as string } : {}) });
      } catch (e) {
        // A guard of the start (skillruns.ts): too deep, too many open runs of one skill, or a parent that is not this pool's.
        if (e instanceof SkillRunRefused) return err(e.code === "too_many" ? 429 : 422, e.code, e.message);
        throw e;
      }
      return started ? json(202, { started: true }) : err(409, "already_started", "a run with this id (or this idempotency key) was already started");
    }

    // The record of one item of one Skill. The pool comes from the token; another pool's agent is "unknown".
    if (p === "/v1/skill-records" && (method === "POST" || method === "PATCH" || method === "GET")) {
      const b = (method === "GET" ? Object.fromEntries(url.searchParams) : (body ?? {})) as Record<string, unknown>;
      const s = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
      const agent = s(b.agent), skill = s(b.skill), itemKey = s(b.itemKey);
      if (!agent || !skill || !itemKey) return err(400, "bad_request", "agent, skill and itemKey are required");
      if (!(await agentIsServed(db, poolId, agent))) return err(404, "unknown_agent", `no agent "${agent}" in this pool`);
      const key: RecordKey = { poolId, agentId: agent, skill, instance: s(b.instance) ?? "", itemKey };
      if (method === "POST") {
        await openRecord(db, key, { version: typeof b.version === "number" ? b.version : undefined, trigger: s(b.trigger), requestedBy: s(b.requestedBy), forUser: s(b.forUser) });
        return json(200, { ok: true });
      }
      if (method === "GET") {
        const r = await readRecord(db, key);
        return r ? json(200, r) : err(404, "no_record", "no record for this item");
      }
      if (b.status !== "done" && b.status !== "failed") return err(400, "bad_request", "status must be done or failed");
      try {
        return (await closeRecord(db, key, b.status, { error: s(b.error), result: b.result })) ? json(200, { ok: true }) : err(404, "no_record", "no record for this item");
      } catch (e) {
        if (e instanceof RecordRejected) return err(400, "record_rejected", e.message);
        throw e;
      }
    }

    // An agent's Claude login, kept sealed in Cloud (cloud/logins.ts): the worker restores it after a restart and stores it after a sign-in or a refresh.
    // The pool comes from the token, the agent from the path, and it must be an agent of that pool. The value is passed through and never logged.
    const login = /^\/v1\/logins\/([^/]+)$/.exec(p);
    if (login && (method === "GET" || method === "PUT")) {
      if (!opts.logins) return err(404, "no_logins", "this runtime keeps no logins in Cloud");
      const agent = decodeURIComponent(login[1]);
      const person = url.searchParams.get("person") || undefined;
      if (person !== undefined && !PERSON.test(person)) return err(400, "bad_request", "person must be letters, digits, _ or -");
      if (!(await agentIsServed(db, poolId, agent))) return err(404, "unknown_agent", `no agent "${agent}" in this pool`);
      try {
        if (method === "GET") {
          const value = await opts.logins.get(poolId, agent, person);
          return value === null ? err(404, "no_login", "no login is stored for this agent") : json(200, { value });
        }
        const value = (body as { value?: unknown } | undefined)?.value;
        if (typeof value !== "string" || !value || Buffer.byteLength(value) > MAX_LOGIN_BYTES) return err(400, "bad_request", "value must be the login file, at most 64 KiB");
        return (await opts.logins.put(poolId, agent, person, value)) ? json(200, { stored: true }) : err(404, "no_logins", "this pool has no Cloud credential to keep the login with");
      } catch (e) {
        return err(502, "cloud_unavailable", `Cloud did not take the login (${e instanceof CloudError ? e.status : (e as Error).name})`);
      }
    }

    // The login gate's outcome (a sign-in in the chat), and a platform failure of a turn (#699): runtime-api tells Cloud with the pool credential.
    // Only for an agent of the worker's own pool (Cloud does not check that the agent is the pool's).
    const toCloud = /^\/v1\/(auth-state|alerts)\/([^/]+)$/.exec(p);
    if (toCloud && method === "POST") {
      const agent = decodeURIComponent(toCloud[2]);
      const b = (body ?? {}) as Record<string, unknown>;
      const text = (v: unknown, max: number): string | undefined => (typeof v === "string" && v && v.length <= max ? v : undefined);
      let send: (() => Promise<boolean>) | undefined;
      if (toCloud[1] === "auth-state") {
        if (!opts.logins?.authState) return err(404, "no_cloud", "this runtime tells no Cloud");
        if (typeof b.state !== "string" || !["ok", "error", "expired", "unconfigured"].includes(b.state)) return err(400, "bad_request", "state must be ok, error, expired or unconfigured");
        if (b.provider !== "claude" && b.provider !== "codex") return err(400, "bad_request", "provider must be claude or codex");
        if (b.person !== undefined && !text(b.person, 200)) return err(400, "bad_request", "person must be a name of at most 200 characters");
        const { state, provider } = b as { state: string; provider: string };
        const auth = opts.logins.authState;
        send = () => auth(poolId, agent, state, provider, text(b.person, 200));
      } else {
        if (!opts.logins?.alert) return err(404, "no_cloud", "this runtime tells no Cloud");
        const cause = text(b.cause, 40);
        const tool = text(b.tool, 200);
        if (!cause || !tool || (b.detail !== undefined && typeof b.detail !== "string")) return err(400, "bad_request", "cause and tool are required; detail is text");
        const alert = opts.logins.alert;
        send = () => alert(poolId, agent, { cause, tool, detail: String(b.detail ?? "").slice(0, 500) });
      }
      if (!(await agentIsServed(db, poolId, agent))) return err(404, "unknown_agent", `no agent "${agent}" in this pool`);
      try {
        return (await send()) ? json(200, { told: true }) : err(404, "no_cloud", "this pool has no Cloud credential");
      } catch (e) {
        return err(502, "cloud_unavailable", `Cloud did not take it (${e instanceof CloudError ? e.status : (e as Error).name})`);
      }
    }

    const sched = /^\/v1\/schedules\/([^/]+)$/.exec(p);
    if (method === "PUT" && sched) {
      const agent = decodeURIComponent(sched[1]);
      const b = (body ?? {}) as { group?: unknown; rows?: unknown };
      if ((b.group !== "skills" && b.group !== "drops") || !Array.isArray(b.rows)) return err(400, "bad_request", "group (skills or drops) and rows are required");
      if (!(await agentIsServed(db, poolId, agent))) return err(404, "unknown_agent", `no agent "${agent}" in this pool`);
      try {
        // The pool comes from the token and the agent from the path, never from the body.
        const rows = (b.rows as Record<string, unknown>[]).map((r) => ({ ...r, agentId: agent, poolId })) as Parameters<typeof replaceSchedules>[1]["rows"];
        await replaceSchedules(db, { poolId, agentId: agent, group: b.group, rows });
      } catch (e) {
        // The id is another pool's or another agent's. Nothing was changed.
        if (e instanceof ScheduleIdTaken) return err(409, "schedule_id_taken", e.message);
        return err(400, "bad_request", (e as Error).message);
      }
      return json(200, { rows: b.rows.length });
    }

    if (method === "GET" && p === "/v1/roster") {
      const r = { rows: await rosterAgents(db, poolId) };
      const version = await rosterVersion(db, poolId);
      const since = url.searchParams.get("since");
      // The values of the `registry:` refs ride with the answer, in memory only: nothing here stores or logs them.
      const resolved = (await opts.registryRefs?.resolve(poolId, r.rows).catch(() => undefined)) ?? new Map<string, { botToken?: string; appToken?: string }>();
      const agents = r.rows.map((x) => ({ id: x.id, source: x.source, config: x.config, ...(resolved.has(x.id) ? { resolved: resolved.get(x.id) } : {}) }));
      // 304 only when the worker has this version AND these values: a rotated token changes the values and not the version (cloud#422).
      if (since !== null && Number(since) === version && (url.searchParams.get("tag") ?? "") === rosterTag(agents)) return json(304);
      return json(200, { version, agents });
    }
    return null;
  };

  const routes: Route[] = [hop1, ...(opts.extraRoutes ?? [])];

  return http.createServer(async (req, res) => {
    const send = (r: Reply) => {
      if (r.body === undefined) { res.writeHead(r.status).end(); return; }
      res.writeHead(r.status, { "content-type": "application/json" }).end(JSON.stringify(r.body));
    };
    try {
      const url = new URL(req.url ?? "/", "http://x");
      if (url.pathname === "/healthz") {
        await db.query("SELECT 1");
        return send(json(200, { ok: true }));
      }
      if (opts.gateway && url.pathname.startsWith("/v1/llm/") && (await opts.gateway(req, res))) return;
      const who = await whoseToken(req);
      if (!who) return send(err(401, "unauthorized", "send a valid bearer token"));
      const body = req.method === "POST" || req.method === "PUT" || req.method === "PATCH" ? await readBody(req) : undefined;
      const wid = req.headers["x-worker-id"];
      const ctx: Ctx = { db, poolId: who.poolId, credential: who.credential, workerId: typeof wid === "string" ? wid : null, url, body };
      for (const r of routes) {
        const out = await r(req, ctx, res);
        if (out) return send(out);
      }
      send(err(404, "not_found", "no such route"));
    } catch (e) {
      const status = (e as { status?: number }).status ?? 500;
      // What failed, in one line, for whoever reads the log: the person at the other end only gets "internal error". The route is its shape (ids out), the message is cut, and there is never a body, a token or a header here.
      if (status === 500) {
        const failure = e instanceof Error ? e : new Error(String(e));
        const shape = (req.url ?? "").split("?")[0]!.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ":id");
        const frames = (failure.stack ?? "").split("\n").filter((l) => /^\s+at /.test(l)).join("\n");
        process.stderr.write(`api error: ${req.method} ${shape} ${failure.name}: ${String(failure.message).slice(0, 200)}${frames ? "\n" + frames : ""}\n`);
      }
      if (!res.headersSent) send(err(status, status === 500 ? "internal" : "bad_request", status === 500 ? "internal error" : (e as Error).message));
    }
  });
}
