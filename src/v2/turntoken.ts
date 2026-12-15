// The turn token (docs/v2/contract.md, "The turn token"): what a turn shows to Tonoman Cloud's API, through the `tonoman` command line tool or the MCP
// endpoint. runtime-api mints it when it hands a turn to a worker; Cloud checks it. The format is the contract between the two, so the bytes are fixed:
//   `tt1.` + base64url(claims JSON, fields in this order, no spaces) + `.` + base64url(HMAC-SHA256(key, `tt1.` + base64url(claims)))
// Nothing is stored for a token. It is never logged.
import { createHmac, timingSafeEqual } from "node:crypto";

export interface TurnClaims {
  v: 1;
  /** The pool of the runtime. */
  pool: string;
  /** The agent's guid. */
  agent: string;
  /** The person, as the channel names them. Reach is worked out from it at each call. */
  user: string;
  /** The work item id of the turn. A token is for this one turn only. */
  turn: string;
  /** Seconds since the epoch. */
  iat: number;
  exp: number;
}
export type NewClaims = Omit<TurnClaims, "v">;

/** The time limit of a turn, in seconds. The worker stops a turn that runs longer (worker/turns.ts). */
export const TURN_TIMEOUT_SECONDS = 20 * 60;
/** A token lives for the turn time limit and this long after it. */
export const TURN_TOKEN_GRACE_SECONDS = 300;
/** Cloud refuses a token that lives longer than this, even when it is signed. */
export const MAX_TURN_TOKEN_SECONDS = 30 * 60;
/** A token with an `iat` this far in the future is refused (a clock that is far off). */
const CLOCK_SKEW_SECONDS = 60;

const PREFIX = "tt1";

/** The turn key is 64 hex characters; the signing key is the 32 bytes they stand for. */
const HEX_KEY = /^[0-9a-f]{64}$/;
const sign = (key: string, text: string): string => createHmac("sha256", Buffer.from(key, "hex")).update(text).digest("base64url");

/** PURE: the key of a pool's turn tokens. Cloud derives it; the runtime gets it when it enrols. */
export function turnKeyFor(cloudSecret: string, poolId: string): string {
  return createHmac("sha256", cloudSecret).update(`turn-key:${poolId}`).digest("hex");
}

/** PURE: the token for a turn. Throws on a key or a claim that cannot make a token. */
export function mintTurnToken(key: string, c: NewClaims): string {
  if (!HEX_KEY.test(key)) throw new Error("the turn key must be 64 lowercase hex characters");
  for (const f of ["pool", "agent", "user", "turn"] as const) if (typeof c[f] !== "string" || !c[f]) throw new Error(`a turn token needs the claim "${f}"`);
  if (!Number.isInteger(c.iat) || !Number.isInteger(c.exp) || c.exp <= c.iat) throw new Error("a turn token must expire after it is made");
  // The field order is part of the format.
  const body = Buffer.from(JSON.stringify({ v: 1, pool: c.pool, agent: c.agent, user: c.user, turn: c.turn, iat: c.iat, exp: c.exp })).toString("base64url");
  return `${PREFIX}.${body}.${sign(key, `${PREFIX}.${body}`)}`;
}

/** PURE: the claims of a token that is good now, or null. Never throws. The signature is compared in constant time. */
export function verifyTurnToken(key: string, token: string, nowSeconds: number = Math.floor(Date.now() / 1000)): TurnClaims | null {
  try {
    if (!HEX_KEY.test(key) || typeof token !== "string" || token.length > 4096) return null;
    const parts = token.split(".");
    if (parts.length !== 3 || parts[0] !== PREFIX) return null;
    const want = Buffer.from(sign(key, `${parts[0]}.${parts[1]}`));
    const given = Buffer.from(parts[2]);
    if (given.length !== want.length || !timingSafeEqual(given, want)) return null;
    const c = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as Partial<TurnClaims>;
    if (!c || c.v !== 1) return null;
    for (const f of ["pool", "agent", "user", "turn"] as const) if (typeof c[f] !== "string" || !c[f]) return null;
    if (!Number.isInteger(c.iat) || !Number.isInteger(c.exp)) return null;
    const { iat, exp } = c as { iat: number; exp: number };
    if (exp - iat > MAX_TURN_TOKEN_SECONDS || exp <= iat) return null;
    if (nowSeconds >= exp || nowSeconds < iat - CLOCK_SKEW_SECONDS) return null;
    return c as TurnClaims;
  } catch {
    return null;
  }
}
