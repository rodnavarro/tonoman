// The conversation rules on the work queue (docs/v2/contract.md, "Queue rules"). They port what the
// v1 conversation workflow did with Temporal:
//   - a message waits 1.5 s for more, and never more than 8 s from the first unread one (the merge);
//   - a new message from the SAME person cancels the turn that person has running (steer); a message
//     from another person waits;
//   - `/stop` cancels, and `/new` cancels and starts a new session;
//   - each person has their own session in a conversation;
//   - a turn whose worker is lost 3 times fails, and the channel gets the restart notice.
// One conversation has at most one queued turn and one running turn. A turn is a `work` row of kind
// `turn` (ref_id = the conversation id). Its id is also the id of its `turn` row.
import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { claimWork, type Claimed } from "./work";

export interface NewMessage {
  id?: string;
  conversationId: string;
  agentId: string;
  poolId: string;
  channel: string;
  /** How to address a reply on the channel. Saved with the conversation; the newest message wins. */
  channelRef?: unknown;
  userId?: string;
  text: string;
  /** Paths of the files attached to the message. */
  media?: string[];
  fromSystem?: boolean;
  /** Brains the message draws on (a Skill's filing it announces). */
  drewOn?: string[];
}

/** A conversation key is the pool's own. Another pool named a key that exists in this one. */
export class ConversationIdTaken extends Error {
  constructor(readonly id: string) {
    super(`the conversation "${id}" belongs to another pool`);
  }
}

export type Enqueued =
  | { kind: "message"; messageId: string; steered: boolean }
  | { kind: "command"; command: "stop" | "new"; cancelledRunning: boolean };

const COMMANDS: Record<string, "stop" | "new"> = { "/stop": "stop", "/new": "new" };

/** PURE: the session a person's turns in a conversation continue in. Same as v1's `sessionKeyOf`
 *  without a provider; the worker adds the provider suffix. */
export function sessionKeyBase(conversation: string, user?: string): string {
  return `${conversation}#${(user ?? "").replace(/[^A-Za-z0-9_-]/g, "") || "platform"}`;
}

async function inTransaction<T>(db: Pool, f: (c: PoolClient) => Promise<T>): Promise<T> {
  const c = await db.connect();
  try {
    await c.query("BEGIN");
    const out = await f(c);
    await c.query("COMMIT");
    return out;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

/** Marks the conversation's running turn cancelled and asks its worker to stop. Returns how many. */
async function cancelRunning(c: PoolClient, conversationId: string, why: "steered" | "stopped", onlyUser?: string | null): Promise<number> {
  const r = await c.query(
    `UPDATE work w SET cancel_requested = true FROM turn t
     WHERE w.kind = 'turn' AND w.ref_id = $1 AND w.state = 'running' AND t.id = w.id AND t.state = 'running'
       AND ($2::boolean = false OR t.user_id IS NOT DISTINCT FROM $3)
     RETURNING w.id`,
    [conversationId, onlyUser !== undefined, onlyUser ?? null],
  );
  const ids = r.rows.map((x) => x.id as string);
  if (ids.length) await c.query("UPDATE turn SET state = 'cancelled', error = $2 WHERE id = ANY($1)", [ids, why]);
  return ids.length;
}

/** Adds a message, or runs a `/stop` or `/new`. One transaction, serialized per conversation. */
export async function enqueueMessage(db: Pool, m: NewMessage): Promise<Enqueued> {
  return inTransaction(db, async (c) => {
    // The upsert takes the conversation's row lock until the commit: two messages of one
    // conversation never run this at the same time.
    // The key is the caller's choice (the channel's own id), so only the pool that made the conversation may change it
    // or add to it. For another pool nothing is written, and nothing after this line runs: no message, no `/stop`.
    const up = await c.query(
      `INSERT INTO conversation (id, agent_id, pool_id, channel, channel_ref) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (id) DO UPDATE SET agent_id = excluded.agent_id, channel = COALESCE(conversation.channel, excluded.channel),
         channel_ref = COALESCE(excluded.channel_ref, conversation.channel_ref)
       WHERE conversation.pool_id = excluded.pool_id
       RETURNING id`,
      [m.conversationId, m.agentId, m.poolId, m.channel, m.channelRef === undefined ? null : JSON.stringify(m.channelRef)],
    );
    if (!up.rowCount) throw new ConversationIdTaken(m.conversationId);

    const command = COMMANDS[m.text.trim().toLowerCase()];
    if (command) {
      const cancelled = await cancelRunning(c, m.conversationId, "stopped");
      await c.query("DELETE FROM work WHERE kind = 'turn' AND ref_id = $1 AND state = 'queued'", [m.conversationId]);
      await c.query("DELETE FROM message WHERE conversation_id = $1 AND turn_id IS NULL", [m.conversationId]);
      await c.query("UPDATE conversation SET ready_at = NULL WHERE id = $1", [m.conversationId]);
      if (command === "new") await c.query("UPDATE conversation SET session_epoch = session_epoch + 1 WHERE id = $1", [m.conversationId]);
      return { kind: "command", command, cancelledRunning: cancelled > 0 };
    }

    const messageId = m.id ?? randomUUID();
    await c.query("INSERT INTO message (id, conversation_id, user_id, text, media, from_system, drew_on, channel) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)", [
      messageId, m.conversationId, m.userId ?? null, m.text, m.media?.length ? JSON.stringify(m.media) : null, m.fromSystem ?? false, m.drewOn?.length ? JSON.stringify(m.drewOn) : null, m.channel,
    ]);
    // Steer: the same person's running turn is cancelled. Another person's message waits.
    const steered = (await cancelRunning(c, m.conversationId, "steered", m.userId ?? null)) > 0;
    await c.query(
      `UPDATE conversation SET ready_at = LEAST(
         now() + interval '1.5 seconds',
         (SELECT min(received_at) FROM message WHERE conversation_id = $1 AND turn_id IS NULL) + interval '8 seconds')
       WHERE id = $1`,
      [m.conversationId],
    );
    await c.query(
      "INSERT INTO work (id, kind, pool_id, ref_id) VALUES ($1, 'turn', $2, $3) ON CONFLICT (ref_id) WHERE kind = 'turn' AND state = 'queued' DO NOTHING",
      [randomUUID(), m.poolId, m.conversationId],
    );
    return { kind: "message", messageId, steered };
  });
}

/**
 * Claims the next work item of the pool. For a turn, it also takes the messages of one person (the
 * one waiting longest) into the turn and builds the turn's payload. A retry of a turn gets the same
 * payload and takes no more messages.
 */
export async function claimNext(db: Pool, o: { poolId: string; workerId: string; kinds?: string[]; claimLeaseSeconds?: number }): Promise<Claimed | null> {
  const w = await claimWork(db, o);
  if (!w || w.kind !== "turn") return w;
  const payload = await prepareTurn(db, w, o.workerId);
  if (!payload) return claimNext(db, o);
  return { ...w, payload };
}

async function prepareTurn(db: Pool, w: Claimed, workerId: string): Promise<Record<string, unknown> | null> {
  if ((w.payload as { turnId?: string } | null)?.turnId) return w.payload as Record<string, unknown>;
  return inTransaction(db, async (c) => {
    const conv = (await c.query("SELECT * FROM conversation WHERE id = $1 FOR UPDATE", [w.refId])).rows[0];
    const first = (await c.query("SELECT user_id FROM message WHERE conversation_id = $1 AND turn_id IS NULL ORDER BY received_at, id LIMIT 1", [w.refId])).rows[0];
    if (!conv || !first) {
      // Nothing to answer: the messages went away (a `/stop`). End the item.
      await c.query("UPDATE work SET state = 'done', lease_owner = NULL, ended_at = now() WHERE id = $1", [w.id]);
      return null;
    }
    const user: string | null = first.user_id;
    const msgs = (await c.query("SELECT id, text, media, from_system, drew_on, channel FROM message WHERE conversation_id = $1 AND turn_id IS NULL AND user_id IS NOT DISTINCT FROM $2 ORDER BY received_at, id", [w.refId, user])).rows;
    const sessionKey = sessionKeyBase(conv.id, user ?? undefined) + (conv.session_epoch > 0 ? `~${conv.session_epoch}` : "");
    const resume = (await c.query("SELECT 1 FROM turn WHERE session_key = $1 AND id <> $2 AND state IN ('done','cancelled') LIMIT 1", [sessionKey, w.id])).rowCount! > 0;
    const last = (await c.query("SELECT state, error FROM turn WHERE conversation_id = $1 AND id <> $2 AND state <> 'running' ORDER BY ended_at DESC NULLS LAST, created_at DESC LIMIT 1", [conv.id, w.id])).rows[0];
    const payload = {
      turnId: w.id,
      conversation: conv.id,
      agent: conv.agent_id,
      channel: conv.channel,
      channelRef: conv.channel_ref ?? undefined,
      // The channel the messages of THIS turn came through, when they all came through one. The conversation's `channel` is the first message's. The caller identity
      // of the turn follows this one (Cloud #576): a Hub message in a Teams conversation is not a Teams message. Absent for an old row or a mix: no identity.
      ...(msgs.length && msgs.every((x) => x.channel && x.channel === msgs[0].channel) ? { messageChannel: msgs[0].channel as string } : {}),
      user,
      text: msgs.map((x) => x.text).join("\n"),
      fromSystem: msgs.every((x) => x.from_system),
      mediaPaths: msgs.flatMap((x) => (Array.isArray(x.media) ? (x.media as string[]) : [])),
      drewOn: [...new Set(msgs.flatMap((x) => (Array.isArray(x.drew_on) ? (x.drew_on as string[]) : [])))],
      sessionKey,
      resume,
      afterInterruption: last?.state === "cancelled" && last.error === "steered",
    };
    await c.query("INSERT INTO turn (id, conversation_id, pool_id, user_id, state, attempts, session_key, started_at, worker_id) VALUES ($1,$2,$3,$4,'running',$5,$6,now(),$7)", [w.id, conv.id, conv.pool_id, user, w.attempt, sessionKey, workerId]);
    await c.query("UPDATE message SET turn_id = $1 WHERE id = ANY($2)", [w.id, msgs.map((x) => x.id)]);
    await c.query("UPDATE work SET payload = $2 WHERE id = $1", [w.id, JSON.stringify(payload)]);
    await c.query("UPDATE conversation SET open_turn_id = $2 WHERE id = $1", [conv.id, w.id]);
    // Messages of other people are still unread: they get the next turn.
    if ((await c.query("SELECT 1 FROM message WHERE conversation_id = $1 AND turn_id IS NULL LIMIT 1", [conv.id])).rowCount) {
      await c.query("INSERT INTO work (id, kind, pool_id, ref_id) VALUES ($1, 'turn', $2, $3) ON CONFLICT (ref_id) WHERE kind = 'turn' AND state = 'queued' DO NOTHING", [randomUUID(), conv.pool_id, conv.id]);
    }
    return payload;
  });
}

/** Stores how a turn ended and frees its conversation. Call it after the work item's result is stored. */
export async function endTurn(db: Pool, id: string, r: { state: "done" | "cancelled" | "failed"; partial?: string; error?: string }): Promise<void> {
  await db.query(
    `UPDATE turn SET state = $2, partial = $3, ended_at = now(),
       attempts = (SELECT attempts FROM work WHERE id = $1),
       error = CASE WHEN $2 = 'cancelled' THEN coalesce(turn.error, $4) ELSE $4 END
     WHERE id = $1`,
    [id, r.state, r.partial ?? null, r.error ?? null],
  );
  await db.query("UPDATE conversation SET open_turn_id = NULL WHERE open_turn_id = $1", [id]);
}

