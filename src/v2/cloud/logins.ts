// An agent's Claude login, kept sealed in Tonoman Cloud as a secret of that agent (second-brain#628).
//
// The worker writes an agent's login to the agent's config folder (\`claude auth login\`, the Hub's sign-in page). A worker's folders go with the pod, so
// a restart or a node move signed the agent out. The worker therefore hands the login's file to runtime-api after a sign-in and whenever Claude Code has
// refreshed it, and asks for it back when the file is missing. runtime-api keeps nothing: it passes the value to Cloud and back with the pool's own
// credential (the worker has none). The value is never written to the database, a log, an event or an error.
import type { Pool } from "pg";
import { CloudClient } from "./client";
import { unseal } from "./seal";

/** PURE: the ref of an agent's Claude login in Cloud: its one login, or one person's (a per-person agent). */
export function loginRef(agent: string, person?: string): string {
  return `claude.login:${agent}${person ? `:${person}` : ""}`;
}

/** A person, as the config folder names them (configHomeFor): letters, digits, `_` and `-`. */
export const PERSON = /^[A-Za-z0-9_-]{1,128}$/;

/** The largest login file taken: a credentials file is a few hundred bytes. */
export const MAX_LOGIN_BYTES = 64 * 1024;

export class CloudLogins {
  constructor(private readonly db: Pool, private readonly o: { sealKey?: string; cloudUrl: string; fetchFn?: typeof fetch }) {}

  private async client(poolId: string): Promise<CloudClient | undefined> {
    const sealed = (await this.db.query("SELECT sealed FROM sealed_credential WHERE pool_id = $1 AND name = 'cloud'", [poolId])).rows[0]?.sealed as Buffer | undefined;
    return sealed ? new CloudClient(this.o.cloudUrl, unseal(sealed, this.o.sealKey), this.o.fetchFn) : undefined;
  }

  /** The stored login, or null: none stored, or a pool with no Cloud credential. */
  async get(poolId: string, agent: string, person?: string): Promise<string | null> {
    const c = await this.client(poolId);
    return c ? c.agentSecret(agent, loginRef(agent, person)) : null;
  }

  /** Stores the login. False for a pool with no Cloud credential (nothing to keep it in). */
  async put(poolId: string, agent: string, person: string | undefined, value: string): Promise<boolean> {
    const c = await this.client(poolId);
    if (!c) return false;
    await c.putAgentSecret(agent, loginRef(agent, person), value);
    return true;
  }
}
