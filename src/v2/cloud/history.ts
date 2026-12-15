// The history of a Hub chat, answered on request (docs/v2/contract.md, "The chat history"). Cloud keeps no message text (POOL-TRACES-STAY-HOME), so the page asks (`history_request`) and the runtime answers ONCE
// from its own database, like a trace: the person's texts (`message`) and the agent's replies (`run_event` of the conversation's turns). Nothing here is logged, and nothing is stored by the answer.
import type { Pool } from "pg";

export const HISTORY_MAX_TURNS = 50;
export const HISTORY_MAX_TEXT = 20_000;
export const HISTORY_MAX_BYTES = 64 * 1024;

export interface HistoryMessage {
  role: "user" | "agent";
  text: string;
  /** ISO time. */
  at: string;
  /** The turn (work item) this belongs to, for the dedupe with the live stream; null for a text that no turn has taken yet. */
  turn: string | null;
  /** The id of the message (a person's text); for an agent text the REPLY id of its final reply, the `id` that the live reply events carry in `body.id`. A reply id starts at "1" in every turn: the key of a reply is (turn, id). */
  id: string;
}
export interface HistoryAnswer {
  messages: HistoryMessage[];
  /** The conversation is not known here, or is not of this agent in this pool. */
  notFound?: true;
}

const cut = (s: string): string => (s.length > HISTORY_MAX_TEXT ? s.slice(0, HISTORY_MAX_TEXT) : s);

/**
 * The exchanges of one conversation of one agent of this pool, oldest first: at most `limit` turns (the newest, never more than 50), each text cut at 20,000 characters, 64 KB of text in all (the oldest are dropped
 * first). The person's own texts only (what a skill wrote on its own (`from_system`) is not theirs), and what the agent answered: the LAST text of each reply (an update replaces the text), the notice of a
 * failed turn (it is a reply), or, when a failed turn posted none, its error in the same sentence the chat shows. The error of one attempt is not shown.
 */
export async function historyOf(db: Pool, poolId: string, q: { agent: string; conversation: string; limit?: unknown }): Promise<HistoryAnswer> {
  const known = await db.query("SELECT 1 FROM conversation WHERE id = $1 AND pool_id = $2 AND agent_id = $3", [q.conversation, poolId, q.agent]);
  if (!known.rowCount) return { messages: [], notFound: true };
  const n = Number(q.limit);
  const limit = Number.isInteger(n) && n >= 1 ? Math.min(n, HISTORY_MAX_TURNS) : HISTORY_MAX_TURNS;

  // The newest turns of the conversation: its turns, and the notices that the runtime wrote for it (a switched-off agent).
  const works = (
    await db.query(
      `SELECT id FROM work WHERE pool_id = $1 AND ((kind = 'turn' AND ref_id = $2) OR (kind = 'notice' AND payload->>'conversation' = $2))
        ORDER BY created_at DESC, id DESC LIMIT $3`,
      [poolId, q.conversation, limit],
    )
  ).rows.map((r) => r.id as string);

  type Item = { at: Date; rank: number; order: string; m: HistoryMessage };
  const items: Item[] = [];
  const users = await db.query(
    "SELECT id, text, received_at, turn_id FROM message WHERE conversation_id = $1 AND NOT from_system AND (turn_id = ANY($2::text[]) OR turn_id IS NULL) ORDER BY received_at, id",
    [q.conversation, works],
  );
  for (const m of users.rows) {
    items.push({ at: m.received_at as Date, rank: 0, order: String(m.id), m: { role: "user", text: cut(String(m.text)), at: (m.received_at as Date).toISOString(), turn: (m.turn_id as string | null) ?? null, id: String(m.id) } });
  }

  const events = works.length ? (await db.query("SELECT id, work_id, at, kind, body FROM run_event WHERE work_id = ANY($1::text[]) AND kind IN ('reply','error') ORDER BY id", [works])).rows : [];
  const replies = new Map<string, { work: string; reply: string; at: Date; text: string; first: number }>();
  const failure = new Map<string, { at: Date; message: string }>();
  for (const e of events as { id: string | number; work_id: string; at: Date; kind: string; body: { id?: unknown; text?: unknown; message?: unknown; attempt?: unknown } | null }[]) {
    const body = e.body ?? {};
    if (e.kind === "reply") {
      const key = `${e.work_id}:${String(body.id ?? "")}`;
      const was = replies.get(key);
      replies.set(key, { work: e.work_id, reply: String(body.id ?? ""), at: was?.at ?? e.at, text: String(body.text ?? ""), first: was?.first ?? Number(e.id) });
    } else if (body.attempt !== true) {
      failure.set(e.work_id, { at: e.at, message: String(body.message ?? "") });
    }
  }
  const answered = new Set<string>();
  for (const r of replies.values()) {
    if (!r.text.trim()) continue;
    answered.add(r.work);
    items.push({ at: r.at, rank: 1, order: String(r.first).padStart(20, "0"), m: { role: "agent", text: cut(r.text), at: r.at.toISOString(), turn: r.work, id: r.reply } });
  }
  for (const [work, f] of failure) {
    if (answered.has(work)) continue; // the turn posted its notice: that is what the chat showed
    items.push({ at: f.at, rank: 1, order: "9" + work, m: { role: "agent", text: cut(`⚠️ I hit an error and couldn't finish that — ${f.message.slice(0, 200)}`), at: f.at.toISOString(), turn: work, id: "error" } });
  }

  items.sort((a, b) => a.at.getTime() - b.at.getTime() || a.rank - b.rank || a.order.localeCompare(b.order));
  // The newest first into the budget, the oldest dropped; the order of the answer is oldest first.
  const out: HistoryMessage[] = [];
  let bytes = 0;
  for (let i = items.length - 1; i >= 0; i--) {
    const size = Buffer.byteLength(items[i]!.m.text);
    if (bytes + size > HISTORY_MAX_BYTES) break;
    bytes += size;
    out.push(items[i]!.m);
  }
  return { messages: out.reverse() };
}
