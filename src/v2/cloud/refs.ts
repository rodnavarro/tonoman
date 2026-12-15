// The `registry:` refs of the channel tokens of Cloud agents (a Slack app made in the Hub stores `registry:slack.bot-token:<app>` and the app token). runtime-api asks
// Cloud for their values with its pool credential (`POST /v1/runtime/secrets/resolve`) and hands them to the worker with the roster, so the worker never talks to Cloud.
//
// A value lives in memory only, for a short time. It is never written to the database, never logged, never put in an event. A ref that Cloud does not resolve gives
// no value, and that agent is left out where the value is needed; the log names the agent and the ref, never a value. runtime-api asks for the agents of the pool it was
// given, and only for the rows that really belong to that pool.
import type { Pool } from "pg";
import { parseRef } from "../../core/secretref";
import { CloudClient, CloudError } from "./client";
import { unseal } from "./seal";

export interface ResolvedTokens {
  botToken?: string;
  appToken?: string;
}
interface RowLike {
  id: string;
  source?: string;
  config: unknown;
}
export interface RegistryRefsOptions {
  sealKey?: string;
  cloudUrl: string;
  /** How long a value is kept in memory, in ms. Default 60 s. */
  ttlMs?: number;
  /** How long "Cloud did not resolve it" is kept, in ms. Default 15 s. */
  missTtlMs?: number;
  now?: () => number;
  fetchFn?: typeof fetch;
  log?: (line: string) => void;
}

const BATCH = 200;

export class RegistryRefs {
  private cache = new Map<string, { at: number; value: string | null }>();
  private said = new Set<string>();
  constructor(private readonly db: Pool, private readonly o: RegistryRefsOptions) {}

  private sayOnce(line: string): void {
    if (this.said.has(line)) return;
    this.said.add(line);
    if (this.said.size > 1000) this.said.clear();
    this.o.log?.(line);
  }

  /** The values of the registry refs of these rows, by the row's id. Only rows that are agents of `poolId` are asked for. Never throws. */
  async resolve(poolId: string, rows: RowLike[]): Promise<Map<string, ResolvedTokens>> {
    const out = new Map<string, ResolvedTokens>();
    try {
      const cloudRows = rows.filter((r) => (r.source ?? "file") === "cloud" && r.config && typeof r.config === "object");
      if (!cloudRows.length) return out;
      const own = new Set((await this.db.query("SELECT id FROM agent WHERE pool_id = $1 AND id = ANY($2)", [poolId, cloudRows.map((r) => r.id)])).rows.map((r) => r.id as string));
      const wanted: { agent: string; ref: string; slot: "botToken" | "appToken" }[] = [];
      for (const r of cloudRows) {
        if (!own.has(r.id)) continue;
        const c = r.config as { botTokenRef?: string | null; appTokenRef?: string | null };
        for (const [slot, ref] of [["botToken", c.botTokenRef], ["appToken", c.appTokenRef]] as const) {
          const p = parseRef(ref);
          if (p?.kind === "registry" && ref) wanted.push({ agent: r.id, ref, slot });
        }
      }
      if (!wanted.length) return out;

      const now = (this.o.now ?? Date.now)();
      const ttl = this.o.ttlMs ?? 60_000;
      const missTtl = this.o.missTtlMs ?? 15_000;
      const key = (w: { agent: string; ref: string }) => `${poolId}|${w.agent}|${w.ref}`;
      const need = wanted.filter((w) => {
        const hit = this.cache.get(key(w));
        return !hit || now - hit.at >= (hit.value === null ? missTtl : ttl);
      });
      for (let i = 0; i < need.length; i += BATCH) await this.ask(poolId, need.slice(i, i + BATCH), key, now);

      for (const w of wanted) {
        const v = this.cache.get(key(w))?.value;
        if (typeof v === "string" && v) (out.get(w.agent) ?? out.set(w.agent, {}).get(w.agent)!)[w.slot] = v;
        else this.sayOnce(`registry refs: agent ${w.agent}: the ref "${w.ref}" did not resolve (Cloud gave no value)`);
      }
    } catch (e) {
      this.sayOnce(`registry refs: failed (${(e as Error).message})`);
    }
    return out;
  }

  /** The values of `registry:` refs of ONE agent of this pool (the keys of its inference route), by the ref as given. Same rules as `resolve`: only an agent of this pool, a short
   *  memory, never written down, never logged; a ref Cloud does not resolve is left out. Never throws. */
  async valuesOf(poolId: string, agent: string, refs: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    try {
      const own = (await this.db.query("SELECT 1 FROM agent WHERE pool_id = $1 AND id = $2", [poolId, agent])).rows.length > 0;
      if (!own || !refs.length) return out;
      const now = (this.o.now ?? Date.now)();
      const ttl = this.o.ttlMs ?? 60_000;
      const missTtl = this.o.missTtlMs ?? 15_000;
      const key = (w: { agent: string; ref: string }) => `${poolId}|${w.agent}|${w.ref}`;
      const items = refs.filter((r) => parseRef(r)?.kind === "registry").map((ref) => ({ agent, ref }));
      const need = items.filter((w) => {
        const hit = this.cache.get(key(w));
        return !hit || now - hit.at >= (hit.value === null ? missTtl : ttl);
      });
      if (need.length) await this.ask(poolId, need, key, now);
      for (const w of items) {
        const v = this.cache.get(key(w))?.value;
        if (typeof v === "string" && v) out.set(w.ref, v);
        else this.sayOnce(`registry refs: agent ${agent}: the ref "${w.ref}" did not resolve (Cloud gave no value)`);
      }
    } catch (e) {
      this.sayOnce(`registry refs: failed (${(e as Error).message})`);
    }
    return out;
  }

  private async ask(poolId: string, items: { agent: string; ref: string }[], key: (w: { agent: string; ref: string }) => string, now: number): Promise<void> {
    const sealed = (await this.db.query("SELECT sealed FROM sealed_credential WHERE pool_id = $1 AND name = 'cloud'", [poolId])).rows[0]?.sealed as Buffer | undefined;
    if (!sealed) return void this.sayOnce(`registry refs: pool ${poolId} has no Cloud credential, so its registry refs are not resolved`);
    try {
      const client = new CloudClient(this.o.cloudUrl, unseal(sealed, this.o.sealKey), this.o.fetchFn);
      const answer = await client.resolveSecrets(items.map(({ agent, ref }) => ({ agent, ref })));
      const byKey = new Map(answer.values.map((v) => [`${v.agent}|${v.ref}`, v.value]));
      for (const w of items) {
        const v = byKey.get(`${w.agent}|${w.ref}`);
        const value = typeof v === "string" && v ? v : null;
        this.cache.set(key(w), { at: now, value });
        if (value) this.said.delete(`registry refs: agent ${w.agent}: the ref "${w.ref}" did not resolve (Cloud gave no value)`);
      }
      if (this.cache.size > 5000) this.cache.clear();
    } catch (e) {
      // A credential that is refused, or a Cloud that is down: no values now, and nothing is kept, so the next roster asks again.
      this.sayOnce(`registry refs: Cloud did not answer for pool ${poolId} (${e instanceof CloudError ? `status ${e.status}` : (e as Error).name})`);
    }
  }
}
