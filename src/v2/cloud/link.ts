// The runtime's side of Hop 2 (docs/v2/contract.md). For each pool that holds a Cloud credential,
// runtime-api runs one loop: it long-polls `sync`, stores the roster and the items, acknowledges
// them, and pushes events, run summaries and the heartbeat. The runtime opens every connection.
import type { Pool } from "pg";
import { agentIsServed } from "../db/agents";
import { enqueueMessage } from "../queue/conversation";
import { historyOf } from "./history";
import { eventsWritten } from "./pushwake";
import { teamsInbound } from "../channels/teams";
import { startSkillRun } from "../queue/skillruns";
import { skillRunStart } from "../../worker/skillstart";
import type { CloudClient, SyncAnswer } from "./client";
import { CloudError, enrol } from "./client";
import { CLOUD_POOL_NAME, TURN_KEY_NAME } from "./turnkeys";
import { seal, unseal } from "./seal";
import { applySignInRequest, pushSignInAnswers } from "./signin";

export const UNSTORED_PAUSE_MS = 5000;

type Item = SyncAnswer["items"][number];

/** Stores the roster. An agent's config is exactly the JSON Cloud serves a v1 worker. Returns how many agents changed.
 *  An agent that came from Cloud follows it: it is added, changed, taken over from another pool of this runtime when it
 *  moved, and DISABLED when the roster no longer names it (a deleted or moved agent must not keep taking jobs here).
 *  An agent from the standalone file (`source = 'file'`) is never changed or disabled by Cloud. */
export async function applyRoster(db: Pool, poolId: string, roster: NonNullable<SyncAnswer["roster"]>): Promise<number> {
  let changed = 0;
  for (const a of roster.agents) {
    const r = await db.query(
      `INSERT INTO agent (id, pool_id, config, source) VALUES ($1, $2, $3, 'cloud')
       ON CONFLICT (id) DO UPDATE SET pool_id = excluded.pool_id, config = excluded.config, enabled = true, config_version = agent.config_version + 1
         WHERE agent.source = 'cloud' AND (agent.pool_id IS DISTINCT FROM excluded.pool_id OR agent.config IS DISTINCT FROM excluded.config OR NOT agent.enabled)`,
      [a.guid, poolId, JSON.stringify(a)],
    );
    changed += r.rowCount ?? 0;
  }
  const gone = await db.query(
    "UPDATE agent SET enabled = false, config_version = config_version + 1 WHERE pool_id = $1 AND source = 'cloud' AND enabled AND id <> ALL($2::text[])",
    [poolId, roster.agents.map((a) => a.guid)],
  );
  return changed + (gone.rowCount ?? 0);
}

export const SWITCHED_OFF = "This agent is switched off.";

/**
 * Answers a Hub chat item for a disabled agent. No worker is involved (a disabled agent is not in the roster): the runtime
 * writes the reply itself, as a finished `notice` work item with one `reply` event, which the push to Cloud sends like the
 * reply of a turn. The id of the work item comes from the item, so an item that Cloud sends again gives one reply. An agent
 * that this pool does not have is not "switched off", so it gets no reply.
 */
async function tellSwitchedOff(db: Pool, poolId: string, itemId: string, agentId: string, p: Record<string, unknown>): Promise<void> {
  if (!(await db.query("SELECT 1 FROM agent WHERE id = $1 AND pool_id = $2", [agentId, poolId])).rowCount) return;
  const conversation = String(p.conversationId ?? `hub:${agentId}:${p.userId ?? ""}`);
  const workId = `off-${itemId}`;
  const made = await db.query(
    `INSERT INTO work (id, kind, pool_id, state, payload, ended_at) VALUES ($1, 'notice', $2, 'done', $3, now()) ON CONFLICT (id) DO NOTHING RETURNING id`,
    [workId, poolId, JSON.stringify({ agent: agentId, conversation, channel: "hub", notice: "disabled" })],
  );
  if (!made.rowCount) return; // sent again before the ack: already answered
  await db.query("INSERT INTO run_event (work_id, seq, kind, body) VALUES ($1, 1, 'reply', $2)", [workId, JSON.stringify({ op: "send", id: "1", conversation, text: SWITCHED_OFF })]);
}

/** Stores one inbound item. Returns false for a kind this runtime does not handle yet (it is not acknowledged). */
export async function applyItem(db: Pool, poolId: string, item: Item, answerTrace: (id: string, t: unknown) => Promise<unknown>, answerHistory?: (id: string, a: unknown) => Promise<unknown>, answerSignIn?: (id: string, a: unknown) => Promise<unknown>): Promise<boolean> {
  const p = item.payload;
  // These three kinds start something on an agent's name. They do not come through the API routes, so they ask here whether the
  // agent is served. An item for an agent that is disabled (or not in this pool) is acknowledged and dropped: Cloud does not send it again.
  if ((item.kind === "chat" || item.kind === "teams" || item.kind === "skill_run") && item.agentId && !(await agentIsServed(db, poolId, item.agentId))) {
    // A person who writes in the Hub to an agent that is switched off gets one line back. Nothing else is queued.
    if (item.kind === "chat") await tellSwitchedOff(db, poolId, item.id, item.agentId, p);
    return true;
  }
  if (item.kind === "chat" && item.agentId) {
    // The item id is the message id. Cloud may send an item again before the ack: the second insert is refused.
    if ((await db.query("SELECT 1 FROM message WHERE id = $1", [item.id])).rowCount) return true;
    await enqueueMessage(db, {
      id: item.id,
      conversationId: String(p.conversationId ?? `hub:${item.agentId}:${p.userId ?? ""}`),
      agentId: item.agentId,
      poolId,
      channel: "hub",
      userId: p.userId ? String(p.userId) : undefined,
      text: String(p.text ?? ""),
    });
    return true;
  }
  if (item.kind === "teams" && item.agentId) {
    // The item carries the raw Bot Framework activity (Cloud has checked its token). Stored once: the item id is the message id.
    if ((await db.query("SELECT 1 FROM message WHERE id = $1", [item.id])).rowCount) return true;
    const m = teamsInbound((p.activity ?? {}) as never);
    if (!m) return true; // typing, a member added: nothing to answer, nothing to keep
    await enqueueMessage(db, {
      id: item.id,
      conversationId: m.conversationId,
      agentId: item.agentId,
      poolId,
      channel: "teams",
      channelRef: m.channelRef,
      userId: m.userId,
      text: m.text,
    });
    return true;
  }
  // A vault changed (Cloud has waited 60 s and checked that it is worth a refresh): one waiting refresh for the vault. The item has no content, only the vault's id.
  if (item.kind === "vault_changed") {
    const vault = typeof p.vault === "string" ? p.vault : "";
    // A person's own vault is not granted to any agent, so a refresh as the agent could not reach it: Cloud names the owner (an account id), and the claim's turn token is that person's (their reach has their own vault).
    const owner = typeof p.user === "string" && p.user.length > 0 && p.user.length <= 200 ? p.user : undefined;
    if (!vault || !item.agentId || !(await agentIsServed(db, poolId, item.agentId))) return true;
    await db.query(
      `INSERT INTO work (id, kind, pool_id, payload)
       SELECT $1, 'vault_refresh', $2, $3
        WHERE NOT EXISTS (SELECT 1 FROM work WHERE pool_id = $2 AND kind = 'vault_refresh' AND state = 'queued' AND payload->>'vault' = $4)
       ON CONFLICT (id) DO NOTHING`,
      [`vr-${item.id}`, poolId, JSON.stringify({ vault, agent: item.agentId, ...(owner ? { user: owner } : {}) }), vault],
    );
    return true;
  }
  if (item.kind === "skill_run" && item.agentId) {
    // Run it now, from the Hub: the run `!skill` or a poll would start for this item, by the same workflow id, so they dedupe.
    const start = skillRunStart({
      agent: item.agentId, skill: String(p.skill ?? ""), instance: typeof p.instance === "string" ? p.instance : undefined, item: String(p.item ?? ""),
      user: typeof p.user === "string" && p.user ? p.user : undefined, force: p.force === true, trigger: "hub", requestedBy: typeof p.requestedBy === "string" ? p.requestedBy : undefined,
    });
    // A Skill this runtime does not have cannot run. The item is acknowledged: asking again would not change that.
    if (start) await startSkillRun(db, { poolId, workflowId: start.workflowId, run: start.run });
    else console.error(`cloud link: no Skill "${String(p.skill)}" to run for agent ${item.agentId}`);
    return true;
  }
  if (item.kind === "trace_request") {
    // Traces stay here. The answer goes to Cloud once, and Cloud keeps no copy.
    const runKey = String(p.runKey ?? "");
    const run = await db.query("SELECT id FROM work WHERE id = $1 AND pool_id = $2", [runKey, poolId]);
    const ev: { rows: any[] } = run.rows[0] ? await db.query("SELECT seq, at, kind, body FROM run_event WHERE work_id = $1 ORDER BY seq", [runKey]) : { rows: [] };
    await answerTrace(
      String(p.requestId),
      run.rows[0]
        ? { runKey, events: ev.rows.map((e) => ({ seq: e.seq, at: e.at.toISOString(), kind: e.kind, body: e.body })) }
        : { runKey, events: [], notFound: true },
    );
    return true;
  }
  if (item.kind === "history_request") {
    // The history of a Hub chat is asked for, answered once, and never kept in Cloud (as a trace). Only a conversation of this pool and of that agent is read; for any other the answer is "not found". Nothing of it is logged.
    const requestId = typeof p.requestId === "string" && p.requestId && p.requestId.length <= 200 ? p.requestId : "";
    if (!requestId) return true; // nobody to answer
    // The agent is the item's own (`agentId`, what Cloud addressed the item to); the payload may repeat it, and a payload that names ANOTHER agent is refused (nothing is read, nothing is answered): the item must not be
    // able to read the conversation of an agent it was not addressed to.
    const agent = item.agentId ?? "";
    if (typeof p.agent === "string" && p.agent && p.agent !== agent) {
      console.error(`cloud link: history_request ${item.id} refused: its payload names another agent than the item`);
      return true;
    }
    const conversation = typeof p.conversation === "string" ? p.conversation : "";
    await answerHistory?.(requestId, agent && conversation ? await historyOf(db, poolId, { agent, conversation, limit: p.limit }) : { messages: [], notFound: true });
    return true;
  }
  if (item.kind === "signin_request") return applySignInRequest(db, poolId, item as never, (id, a) => (answerSignIn ?? (async () => undefined))(id, a));
  if (item.kind === "schedules_request") {
    // Read only: the source of a schedule is the agent's skills in Cloud. This is the runtime's state of them.
    const r = await db.query(
      `SELECT s.id, s.agent_id, s.skill, s.cron, s.tz, s.next_run_at, s.enabled, w.ended_at AS last_run_at, w.state AS last_state
         FROM schedule s LEFT JOIN work w ON w.id = s.last_work_id WHERE s.pool_id = $1 ORDER BY s.next_run_at NULLS LAST, s.id`,
      [poolId],
    );
    await answerTrace(String(p.requestId), {
      schedules: r.rows.map((x) => ({
        id: x.id, agent: x.agent_id, skill: x.skill, cron: x.cron, tz: x.tz, enabled: x.enabled,
        nextRunAt: x.next_run_at?.toISOString() ?? null, lastRunAt: x.last_run_at?.toISOString() ?? null, lastState: x.last_state ?? null,
      })),
    });
    return true;
  }
  return false;
}

// --- pushes ------------------------------------------------------------------------------------

async function cursor(db: Pool, poolId: string, name: string): Promise<string> {
  return (await db.query("SELECT value FROM cloud_cursor WHERE pool_id = $1 AND name = $2", [poolId, name])).rows[0]?.value ?? "";
}
const setCursor = (db: Pool, poolId: string, name: string, value: string) =>
  db.query("INSERT INTO cloud_cursor (pool_id, name, value) VALUES ($1,$2,$3) ON CONFLICT (pool_id, name) DO UPDATE SET value = excluded.value", [poolId, name, value]);

/** The events of a Hub chat that leave the runtime: the answer (`reply`) and the failure of the turn (`error`; the error of one attempt stays in the trace). A trace stays here
 *  (`POOL-TRACES-STAY-HOME`): a prompt, a tool call and its output are asked for on demand, never pushed. */
const PUSHED_KINDS = new Set(["reply", "error"]);

/** A group Cloud refused for good (404: an agent that is not this pool's there) is skipped. Any other failure stops the push. */
const refused = (e: unknown) => e instanceof CloudError && e.status === 404;

/** Sends the answers of Hub chats written since the last push, grouped by work item, for the Hub's live view. Events of a
 *  Slack or Teams turn, a job or a skill run are never sent. The cursor moves past every row scanned; a send that fails for
 *  another reason than a refusal keeps it before that group, and the error is thrown after the rest was sent. */
export async function pushEvents(
  db: Pool,
  poolId: string,
  client: Pick<CloudClient, "events">,
  opts: { maxHoldMs?: number; onHeld?: () => void; warn?: (s: string) => void; limit?: number } = {},
): Promise<number> {
  // THE CURSOR IS A TRANSACTION ID, NOT A ROW ID. The rows of every transaction older than the oldest one that is still running (`writersBound`) are final: each is committed or rolled back, so a
  // later scan cannot find an earlier row that was not there yet. (An id cursor lost the row of a transaction that stayed open while a later one committed.) `events_tx` is the lowest transaction id
  // that is not fully sent; rows written before migration 0019 have no transaction id and are still taken by the old id cursor (`events`), once.
  const fromTx = BigInt((await cursor(db, poolId, "events_tx")) || 0);
  const legacy = Number((await cursor(db, poolId, "events")) || 0);
  const limit = opts.limit ?? 2000;
  const bound = await writersBound(db);
  const scan = await db.query(
    // A turn names its conversation by its row. A `notice` that the runtime wrote itself (a disabled agent) names it in its payload.
    `SELECT e.id, e.work_id, e.seq, e.kind, e.body, e.txid::text AS txid,
            COALESCE(c.agent_id, CASE WHEN w.kind = 'notice' THEN w.payload->>'agent' END) AS agent_id,
            COALESCE(c.id, CASE WHEN w.kind = 'notice' THEN w.payload->>'conversation' END) AS conversation_id,
            COALESCE(c.channel, CASE WHEN w.kind = 'notice' THEN w.payload->>'channel' END) AS channel,
            (e.txid IS NULL OR e.txid < $6::xid8 OR e.at <= now() - make_interval(secs => $4)) AS settled
       FROM run_event e
       JOIN work w ON w.id = e.work_id
       LEFT JOIN conversation c ON w.kind = 'turn' AND c.id = w.ref_id
      WHERE w.pool_id = $1 AND ((e.txid IS NOT NULL AND e.txid >= $2::xid8) OR (e.txid IS NULL AND e.id > $3))
      ORDER BY e.txid NULLS FIRST, e.id LIMIT $5`,
    [poolId, fromTx.toString(), legacy, (opts.maxHoldMs ?? DEFAULT_MAX_HOLD_MS) / 1000, limit, bound.toString()],
  );
  const all = scan.rows as { id: string | number; work_id: string; seq: number; kind: string; body: any; txid: string | null; agent_id: string | null; conversation_id: string | null; channel: string | null; settled: boolean }[];
  // The rows of finished transactions, in the order of the transactions; the first row of a transaction that may still have a partner to commit stops the scan (it waits for the next push).
  const stop = all.findIndex((x) => !x.settled);
  let rows = stop === -1 ? all : all.slice(0, stop);
  if (stop !== -1) opts.onHeld?.();
  // Rows older than the hold limit were sent although a writer that is older still has its transaction open: an event that writer commits later is below the cursor and would never be sent. This is never silent.
  const forced = rows.filter((x) => x.txid !== null && BigInt(x.txid) >= bound);
  if (forced.length) {
    const warn = opts.warn ?? ((s: string) => console.error(s));
    warn(`cloud link ${poolId}: WARNING events pushed past an open transaction (id ${bound}) that has held for over ${(opts.maxHoldMs ?? DEFAULT_MAX_HOLD_MS) / 1000} s; ${forced.length} event(s) sent; an event that transaction writes later will not be sent`);
  }
  // A full page: its last transaction may go on in the next rows, so it is left for the next scan whole (a transaction of more rows than a page is taken whole by a page of its own).
  let more = false;
  if (stop === -1 && all.length === limit) {
    const lastTx = all[all.length - 1]!.txid;
    const whole = lastTx === null ? rows : rows.filter((x) => x.txid !== lastTx);
    // One transaction that fills the whole page: look again with a page 50 times as large (nothing has been sent yet), so its rows are taken whole.
    if (!whole.length && lastTx !== null) return pushEvents(db, poolId, client, { ...opts, limit: limit * 50 });
    more = true;
    if (whole.length) rows = whole;
  }
  const byItem = new Map<string, { firstTx: bigint | null; firstId: number; agent: string; conversation: string; events: Array<{ seq: number; kind: string; body: unknown }> }>();
  for (const e of rows) {
    if (e.channel !== "hub" || !e.agent_id || !PUSHED_KINDS.has(e.kind)) continue;
    if (e.kind === "error" && e.body?.attempt === true) continue; // one attempt of a turn: the turn may repair it (a retried attempt is not a failure)
    const g = byItem.get(e.work_id) ?? { firstTx: e.txid === null ? null : BigInt(e.txid), firstId: Number(e.id), agent: e.agent_id, conversation: e.conversation_id as string, events: [] };
    g.events.push({ seq: e.seq, kind: e.kind, body: e.body });
    byItem.set(e.work_id, g);
  }
  let failure: unknown;
  let stopBefore: bigint | null = null;
  let legacyStop: number | null = null; // the lowest id of a failed group of old rows (no transaction id)
  for (const [item, g] of byItem) {
    try {
      await client.events(g.agent, item, g.events, g.conversation);
    } catch (e) {
      if (refused(e)) continue;
      failure ??= e;
      if (g.firstTx !== null && (stopBefore === null || g.firstTx < stopBefore)) stopBefore = g.firstTx;
      if (g.firstTx === null && (legacyStop === null || g.firstId < legacyStop)) legacyStop = g.firstId;
    }
  }
  // Where the cursors go. Legacy rows (no transaction id): past the last one scanned. Transactions: past everything scanned, but never past a group that failed (it is sent again, and the later ones with it); a held row
  // keeps the cursor at its own transaction; a full page moves it to the last whole transaction; a scan that took everything moves it to the snapshot's bound.
  const legacyIds = rows.filter((x) => x.txid === null).map((x) => Number(x.id));
  if (legacyIds.length) {
    const upto = legacyStop !== null ? legacyStop - 1 : Math.max(...legacyIds);
    if (upto > legacy) await setCursor(db, poolId, "events", String(upto));
  }
  // The cursor never passes the bound of the running writers (`snap`): a transaction that is still open is invisible here (its rows are not in the scan at all) and may commit later with a row below the later ones. A held row
  // does not matter for it. Only a row sent because it is older than the hold limit (a stuck transaction) moves it past that bound, to just after the last row sent.
  let to: bigint = fromTx;
  const snap: bigint | null = all.length ? bound : null;
  const lastTx = rows.filter((x) => x.txid !== null).at(-1)?.txid ?? null;
  if (snap !== null) {
    let base = snap;
    if (stop === -1 && more && lastTx !== null && BigInt(lastTx) + 1n < base) base = BigInt(lastTx) + 1n;
    to = base;
    if (lastTx !== null && BigInt(lastTx) >= to) to = BigInt(lastTx) + 1n;
    if (to < fromTx) to = fromTx;
  }
  if (stopBefore !== null && stopBefore < to) to = stopBefore;
  if (to > fromTx) await setCursor(db, poolId, "events_tx", to.toString());
  if (failure) throw failure;
  return rows.length;
}

/** Sends a summary of each run that changed since the last push, one call per agent. No message text. A refused agent is
 *  skipped; any other failure keeps the cursor before that agent's oldest run, and the error is thrown after the rest was sent. */
export async function pushRuns(db: Pool, poolId: string, client: Pick<CloudClient, "runs">): Promise<number> {
  const after = (await cursor(db, poolId, "runs")) || "1970-01-01T00:00:00Z";
  const r = await db.query(
    `SELECT w.id, w.kind, w.state, w.started_at, w.ended_at, w.usage, w.ref_id, t.user_id,
            COALESCE(j.agent_id, c.agent_id, w.payload->>'agentId') AS agent_id,
            date_trunc('milliseconds', GREATEST(w.created_at, w.started_at, w.ended_at)) AS changed
       FROM work w LEFT JOIN job j ON j.work_id = w.id
       LEFT JOIN conversation c ON w.kind = 'turn' AND c.id = w.ref_id
       LEFT JOIN turn t ON w.kind = 'turn' AND t.id = w.id
      WHERE w.pool_id = $1 AND w.kind IN ('turn','skill_run','job') AND date_trunc('milliseconds', GREATEST(w.created_at, w.started_at, w.ended_at)) > $2::timestamptz
      ORDER BY changed LIMIT 200`,
    [poolId, after],
  );
  const byAgent = new Map<string, { oldest: Date; runs: unknown[] }>();
  for (const x of r.rows) {
    if (!x.agent_id) continue;
    const u = (x.usage ?? {}) as Record<string, number>;
    const g = byAgent.get(x.agent_id) ?? { oldest: new Date(x.changed), runs: [] };
    g.runs.push({
      key: x.id,
      agent: x.agent_id,
      conversation: x.kind === "turn" ? x.ref_id : undefined,
      user: x.user_id ?? undefined,
      kind: x.kind,
      state: x.state,
      startedAt: x.started_at?.toISOString(),
      finishedAt: x.ended_at?.toISOString(),
      tokensIn: x.usage ? u.inputTokens ?? 0 : undefined,
      tokensOut: x.usage ? u.outputTokens ?? 0 : undefined,
      costUsd: x.usage ? u.costUsd ?? 0 : undefined,
    });
    byAgent.set(x.agent_id, g);
  }
  let failure: unknown;
  let stopBefore: Date | null = null;
  let sent = 0;
  for (const g of byAgent.values()) {
    try {
      await client.runs(g.runs);
      sent += g.runs.length;
    } catch (e) {
      if (refused(e)) continue;
      failure ??= e;
      if (stopBefore === null || g.oldest < stopBefore) stopBefore = g.oldest;
    }
  }
  const to = stopBefore ? new Date(stopBefore.getTime() - 1) : r.rows.length ? new Date(r.rows[r.rows.length - 1].changed) : null;
  if (to && to.toISOString() > new Date(after).toISOString()) await setCursor(db, poolId, "runs", to.toISOString());
  if (failure) throw failure;
  return sent;
}

/** The load the heartbeat reports. A worker counts as alive for 90 s after it was last seen. */
export async function loadOf(db: Pool, poolId: string) {
  const r = await db.query(
    `SELECT (SELECT count(*) FROM worker WHERE pool_id = $1 AND last_seen_at > now() - interval '90 seconds')::int AS workers,
            (SELECT COALESCE(sum(slots),0) FROM worker WHERE pool_id = $1 AND last_seen_at > now() - interval '90 seconds')::int AS slots,
            (SELECT count(*) FROM work WHERE pool_id = $1 AND state = 'queued')::int AS queued,
            (SELECT count(*) FROM work WHERE pool_id = $1 AND state = 'running')::int AS running`,
    [poolId],
  );
  const x = r.rows[0];
  return { workers: x.workers as number, queued: x.queued as number, running: x.running as number, freeSlots: Math.max(0, (x.slots as number) - (x.running as number)) };
}

// --- the loop ----------------------------------------------------------------------------------

/** One round: sync (waiting up to `wait` s), store, acknowledge, push. Returns the version held, and how many
 *  items it could not store (a kind this runtime does not handle yet). Those are not acknowledged and not dropped.
 *  A push that fails is logged and tried again next round: it never costs the version, so the roster is not pulled again. */
export async function round(db: Pool, poolId: string, client: CloudClient, since: string, wait: number, signal?: AbortSignal, log: (s: string) => void = () => {}): Promise<{ version: string; unstored: number }> {
  const a = await client.sync(since, wait, signal);
  if (a.roster) await applyRoster(db, poolId, a.roster);
  const stored: string[] = [];
  for (const item of a.items) if (await applyItem(db, poolId, item, (id, t) => client.trace(id, t), (id, a) => client.history(id, a), (id, a) => client.signIn(id, a))) stored.push(item.id);
  if (stored.length) await client.ack(stored);
  for (const [name, push] of [["runs", () => pushRuns(db, poolId, client)], ["events", () => pushEventsSerial(db, poolId, client)], ["signin", () => pushSignInAnswers(db, poolId, client)]] as const) {
    try {
      await push();
    } catch (e) {
      log(`cloud link ${poolId}: pushing ${name}: ${(e as Error).message}`);
    }
  }
  return { version: a.version, unstored: a.items.length - stored.length };
}

/** The lowest transaction id that may still commit rows that the next scan cannot see: the oldest transaction id held by ANOTHER connection to this database (`pg_stat_activity.backend_xid`, set at the first write), or
 *  the next id to be assigned when there is none. It is read BEFORE the scan: a writer that got its id after this read has an id at or above the bound, and one that finished before it is committed and visible to the scan.
 *  Only this database counts (the snapshot's xmin would also wait for a long transaction of any other database on the cluster). The 32-bit id of the activity view is widened by its distance (wrapping) from the next id: an active id may be above it (assigned after the snapshot) or below it. */
async function writersBound(db: Pool): Promise<bigint> {
  const r = await db.query(
    `WITH s AS (SELECT pg_snapshot_xmax(pg_current_snapshot())::text::bigint AS xmax),
          a AS (SELECT backend_xid::text::bigint AS x FROM pg_stat_activity WHERE datname = current_database() AND backend_xid IS NOT NULL AND pid <> pg_backend_pid())
     SELECT LEAST(s.xmax, COALESCE(MIN(s.xmax + CASE WHEN d.diff < 2147483648 THEN d.diff ELSE d.diff - 4294967296 END), s.xmax))::text AS bound
       FROM s LEFT JOIN a ON true LEFT JOIN LATERAL (SELECT (a.x - s.xmax % 4294967296 + 4294967296) % 4294967296 AS diff) d ON true GROUP BY s.xmax`,
  );
  return BigInt(r.rows[0].bound);
}

/** The longest a row waits for an open transaction that was started before it: after that it is sent (a writer that has been open for 30 s is stuck, and the chat must go on). */
export const DEFAULT_MAX_HOLD_MS = 30_000;

/** One push of events at a time for a pool: the round (after its long poll) and the fast path (right after a write) share one cursor, so two at once would send the same events twice. */
const pushLocks = new Map<string, Promise<unknown>>();
export function pushEventsSerial(db: Pool, poolId: string, client: Pick<CloudClient, "events">, opts: Parameters<typeof pushEvents>[3] = {}): Promise<number> {
  const run = (pushLocks.get(poolId) ?? Promise.resolve()).catch(() => {}).then(() => pushEvents(db, poolId, client, opts));
  pushLocks.set(poolId, run);
  void run.catch(() => {}).finally(() => pushLocks.get(poolId) === run && pushLocks.delete(poolId));
  return run;
}

/** A short pause after a wake-up, so that the events of one burst go in one push. */
export const EVENT_BATCH_MS = 50;
/** While rows are held for an open transaction, look again this often. */
export const EVENT_HELD_RETRY_MS = 100;

/** Starts the loop of every pool that holds a Cloud credential. Each pool's heartbeat has its own timer and its own try,
 *  so a round that keeps failing does not take the pool offline (a quiet pool loses its Teams messages after 2 minutes). Returns the way to stop. */
export async function startCloudLink(
  db: Pool,
  o: { sealKey?: string; version: string; heartbeatMs?: number; log?: (s: string) => void; eventSafetyMs?: number; eventBackoffMs?: number },
  make: (credential: string) => CloudClient,
): Promise<() => void> {
  const log = o.log ?? (() => {});
  const pools = await db.query("SELECT pool_id, sealed FROM sealed_credential WHERE name = 'cloud'");
  const ac = new AbortController();
  const timers: NodeJS.Timeout[] = [];
  for (const row of pools.rows) {
    const poolId = row.pool_id as string;
    const client = make(unseal(row.sealed, o.sealKey));
    const beat = async () => {
      try {
        await client.heartbeat({ version: o.version, ...(await loadOf(db, poolId)) });
      } catch (e) {
        log(`cloud link ${poolId}: heartbeat: ${(e as Error).message}`);
      }
    };
    void beat();
    const timer = setInterval(() => void beat(), o.heartbeatMs ?? 30_000);
    timer.unref();
    timers.push(timer);
    // The events leave as soon as they are written, on a path of their own: the long poll below (25 s) must not hold them. It wakes when runtime-api writes events (and, for a writer that does not say so, each
    // `eventSafetyMs`), waits the settle time, and sends. A failure is tried again with a backoff (the events are in the database, nothing is lost); the answer to a refusal is the one of `pushEvents`.
    void (async () => {
      let wake: (() => void) | undefined;
      let dirty = false; // events were written while a push was running (or failed): look again at once, never wait for the timer
      const onWritten = () => {
        dirty = true;
        wake?.();
      };
      eventsWritten.on("written", onWritten);
      ac.signal.addEventListener("abort", () => (eventsWritten.off("written", onWritten), wake?.()), { once: true });
      let failures = 0;
      while (!ac.signal.aborted) {
        if (!dirty) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, o.eventSafetyMs ?? 2000);
            wake = () => (clearTimeout(timer), resolve());
          });
        }
        wake = undefined;
        dirty = false;
        if (ac.signal.aborted) return;
        await new Promise((r) => setTimeout(r, EVENT_BATCH_MS));
        try {
          let held = false;
          await pushEventsSerial(db, poolId, client, { onHeld: () => (held = true) });
          failures = 0;
          if (held) {
            dirty = true; // rows wait for an open transaction: look again soon
            await new Promise((r) => setTimeout(r, EVENT_HELD_RETRY_MS));
          }
        } catch (e) {
          failures++;
          dirty = true; // the events are still in the database: try again, after a backoff of 0.5 s, 1 s, 2 s ... at most 30 s
          log(`cloud link ${poolId}: pushing events: ${(e as Error).message}`);
          await new Promise((r) => setTimeout(r, Math.min((o.eventBackoffMs ?? 500) * 2 ** (failures - 1), 30_000)));
        }
      }
    })();
    void (async () => {
      let since = "";
      while (!ac.signal.aborted) {
        try {
          const r = await round(db, poolId, client, since, 25, ac.signal, log);
          since = r.version;
          // Cloud answers `sync` at once while an item is pending. An item this runtime cannot store stays
          // pending, so wait before asking again, or the loop would call Cloud as fast as it can.
          if (r.unstored > 0) await new Promise((res) => setTimeout(res, UNSTORED_PAUSE_MS));
        } catch (e) {
          if (ac.signal.aborted) return;
          log(`cloud link ${poolId}: ${(e as Error).message}`);
          await new Promise((r) => setTimeout(r, 5000));
        }
      }
    })();
  }
  return () => {
    ac.abort();
    for (const t of timers) clearInterval(t);
  };
}

/** For each pool that names an enrolment token and holds no Cloud credential yet: exchanges the token and seals the credential. */
export async function enrolPools(
  db: Pool,
  cloudUrl: string,
  pools: Array<{ name: string; cloudEnrolEnv?: string }>,
  env: NodeJS.ProcessEnv,
  version: string,
  exchange: typeof enrol = enrol,
): Promise<number> {
  let done = 0;
  for (const p of pools) {
    const token = p.cloudEnrolEnv ? env[p.cloudEnrolEnv] : undefined;
    if (!token) continue;
    if ((await db.query("SELECT 1 FROM sealed_credential WHERE pool_id = $1 AND name = 'cloud'", [p.name])).rowCount) continue;
    const answer = await exchange(cloudUrl, token, version);
    const a = typeof answer === "string" ? { credential: answer } : answer;
    const put = (name: string, value: string) => db.query("INSERT INTO sealed_credential (pool_id, name, sealed) VALUES ($1, $2, $3) ON CONFLICT (pool_id, name) DO UPDATE SET sealed = EXCLUDED.sealed", [p.name, name, seal(value, env.TONOMAN_SEAL_KEY)]);
    // The turn key and Cloud's pool id first: the credential row is what says "enrolled", so a failure here is tried again at the next start.
    if (a.turnKey && /^[0-9a-f]{64}$/.test(a.turnKey)) await put(TURN_KEY_NAME, a.turnKey);
    if (a.cloudPoolId) await put(CLOUD_POOL_NAME, a.cloudPoolId);
    await put("cloud", a.credential);
    done += 1;
  }
  return done;
}
