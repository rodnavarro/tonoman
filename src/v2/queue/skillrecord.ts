// The durable record of one item of one Skill (v1 kept it in Cloud's registry; docs/v2/contract.md, "Skill records").
// `run-skill` reads it to skip an item that is done or given up. The agent's file tool closes it.
// Every query names the pool, so a pool never sees or changes another pool's record.
import type { Pool } from "pg";

export interface RecordKey {
  poolId: string;
  agentId: string;
  skill: string;
  /** The copy of the Skill. Empty for the first copy. */
  instance: string;
  itemKey: string;
}

export interface RecordStatus {
  status: "running" | "done" | "failed";
  attempts: number;
  error?: string;
  result?: unknown;
}

/** The longest result a record keeps (serialized). A result is a summary and links, not a document. */
export const MAX_RESULT_BYTES = 64 * 1024;
const MAX_ERROR_CHARS = 2000;

/** Things that look like a credential. The Hub reads a record, so none of them may be stored. */
const SECRET_SHAPES = [
  /xox[abpr]-[A-Za-z0-9-]{8,}/,
  /xapp-[A-Za-z0-9-]{8,}/,
  /sk-ant-[A-Za-z0-9_-]{8,}/,
  // A bearer token is refused by either rule. (1) A run of 16 or more token characters, hyphen included, with a digit in
  // it: a base64url token has hyphens. (2) A run of 20 or more characters with no hyphen after it, digit or not: prose
  // has hyphens ("Bearer credentials-token-format"), and a random token of 20 characters or more often has no digit.
  /\bBearer\s+(?=[A-Za-z0-9._~+/=-]*\d)[A-Za-z0-9._~+/=-]{16,}/i,
  /\bBearer\s+[A-Za-z0-9._~+/=]{20,}(?![A-Za-z0-9._~+/=-])/i,
  /\btpc_[A-Za-z0-9]{16,}/,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/,
  /aws_?secret_?access_?key["'\s:=]+[A-Za-z0-9/+=]{40}/i,
  /\bsk-[A-Za-z0-9_-]{20,}/,
  /github_pat_[A-Za-z0-9_]{20,}/,
  /AIza[0-9A-Za-z_-]{35}/,
  /sk_live_[A-Za-z0-9]{16,}/,
  /hooks\.slack\.com\/services\//,
  /https?:\/\/[^\s/:@]+:[^\s/@]+@/,
  /[?&]sig=[A-Za-z0-9%+/=]{16,}/,
  /\\?"password\\?"\s*:\s*\\?"[^"\\]+/i, // the result is stored as JSON, so its quotes may be escaped
  /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./,
  /gh[pousr]_[A-Za-z0-9]{20,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];

export class RecordRejected extends Error {}

/** Throws `RecordRejected` when the text is too big or looks like it holds a credential. */
export function checkRecordText(result: unknown, error: string | undefined): { result: string | null; error: string | null } {
  const r = result === undefined || result === null ? null : JSON.stringify(result);
  if (r !== null && Buffer.byteLength(r) > MAX_RESULT_BYTES) throw new RecordRejected(`result is larger than ${MAX_RESULT_BYTES} bytes`);
  const e = error === undefined ? null : error.slice(0, MAX_ERROR_CHARS);
  for (const t of [r, e]) if (t && SECRET_SHAPES.some((re) => re.test(t))) throw new RecordRejected("the record looks like it holds a credential");
  return { result: r, error: e };
}

/** A launch of the item: the record is `running`, and `attempts` counts launches. */
export async function openRecord(db: Pool, k: RecordKey, o: { version?: number; trigger?: string; requestedBy?: string; forUser?: string } = {}): Promise<void> {
  await db.query(
    `INSERT INTO skill_record (pool_id, agent_id, skill, instance, item_key, status, version, trigger, requested_by, for_user)
     VALUES ($1,$2,$3,$4,$5,'running',$6,$7,$8,$9)
     ON CONFLICT (pool_id, agent_id, skill, instance, item_key)
     DO UPDATE SET status = 'running', attempts = skill_record.attempts + 1, error = NULL, result = NULL, version = EXCLUDED.version,
       trigger = EXCLUDED.trigger, requested_by = EXCLUDED.requested_by, for_user = EXCLUDED.for_user, updated_at = now()`,
    [k.poolId, k.agentId, k.skill, k.instance, k.itemKey, o.version ?? null, o.trigger ?? null, o.requestedBy ?? null, o.forUser ?? null],
  );
}

/** Closes the record. False when there is no such record in this pool. */
export async function closeRecord(db: Pool, k: RecordKey, status: "done" | "failed", o: { error?: string; result?: unknown } = {}): Promise<boolean> {
  const t = checkRecordText(o.result, o.error);
  const r = await db.query(
    `UPDATE skill_record SET status = $6, error = $7, result = $8::jsonb, updated_at = now()
     WHERE pool_id = $1 AND agent_id = $2 AND skill = $3 AND instance = $4 AND item_key = $5`,
    [k.poolId, k.agentId, k.skill, k.instance, k.itemKey, status, t.error, t.result],
  );
  return (r.rowCount ?? 0) > 0;
}

export async function readRecord(db: Pool, k: RecordKey): Promise<RecordStatus | undefined> {
  const r = await db.query(
    "SELECT status, attempts, error, result FROM skill_record WHERE pool_id = $1 AND agent_id = $2 AND skill = $3 AND instance = $4 AND item_key = $5",
    [k.poolId, k.agentId, k.skill, k.instance, k.itemKey],
  );
  const x = r.rows[0];
  return x ? { status: x.status, attempts: x.attempts, ...(x.error ? { error: x.error } : {}), ...(x.result ? { result: x.result } : {}) } : undefined;
}
