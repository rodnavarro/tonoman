// The index of a vault (the map and topics that the refresh job worked out) goes to Cloud with the POOL credential, which only runtime-api holds
// (docs/v2/contract.md, "Vault refresh"). The worker returns it in the result of its job. Here it is checked and sent: the vault must be the vault of the item
// that was claimed, and the index is small and has only the fields that Cloud's index takes. It is never the text of a page: a title, a link, a count.
import type { Pool } from "pg";
import { CloudClient } from "./client";
import { unseal } from "./seal";

/** The most bytes of an index that runtime-api sends on. A larger result is dropped, and Cloud keeps its last index. */
export const MAX_INDEX_BYTES = 1024 * 1024;
/** The most rounds of a partial refresh that run one after the other (each reads a batch of pages). */
export const MAX_REFRESH_ROUNDS = 50;

export interface IndexBody {
  state: "fresh" | "stale" | "failed";
  revision?: string;
  generatedAt?: string;
  stats?: Record<string, number>;
  graph?: unknown;
  detail?: string;
}

/** PURE: what runtime-api publishes from the result of a vault refresh, or null when nothing is to be published. `claimed` is the vault of the item the worker claimed. */
export function indexFromResult(claimed: string, result: unknown): { body: IndexBody | null; again: boolean } {
  const r = result && typeof result === "object" && !Array.isArray(result) ? (result as Record<string, unknown>) : null;
  // A worker must not publish for a vault it was not asked about.
  if (!r || r.vault !== claimed) return { body: null, again: false };
  const again = r.again === "soon";
  const p = r.publish && typeof r.publish === "object" && !Array.isArray(r.publish) ? (r.publish as Record<string, unknown>) : null;
  if (!p || (p.state !== "fresh" && p.state !== "stale" && p.state !== "failed")) return { body: null, again };
  const body: IndexBody = { state: p.state };
  if (typeof p.revision === "string") body.revision = p.revision.slice(0, 200);
  if (typeof p.generatedAt === "string") body.generatedAt = p.generatedAt.slice(0, 40);
  if (p.stats && typeof p.stats === "object" && !Array.isArray(p.stats)) body.stats = p.stats as Record<string, number>;
  if (p.graph !== undefined) body.graph = p.graph;
  if (typeof p.detail === "string") body.detail = p.detail.slice(0, 500);
  if (Buffer.byteLength(JSON.stringify(body)) > MAX_INDEX_BYTES) return { body: null, again };
  return { body, again };
}

export class VaultIndex {
  private said = new Set<string>();
  constructor(private readonly db: Pool, private readonly o: { sealKey?: string; cloudUrl: string; fetchFn?: typeof fetch; log?: (s: string) => void }) {}

  /** Sends the index of one vault. Never throws: a Cloud that is down only means Cloud keeps its last index until the next refresh. */
  async publish(poolId: string, vault: string, body: IndexBody): Promise<void> {
    try {
      const sealed = (await this.db.query("SELECT sealed FROM sealed_credential WHERE pool_id = $1 AND name = 'cloud'", [poolId])).rows[0]?.sealed as Buffer | undefined;
      if (!sealed) return; // a pool with no Cloud credential has no Cloud to tell
      await new CloudClient(this.o.cloudUrl, unseal(sealed, this.o.sealKey), this.o.fetchFn).putIndex(vault, body);
    } catch (e) {
      const line = `vault index: Cloud did not take the index of a vault (${(e as Error).name})`;
      if (!this.said.has(line)) {
        this.said.add(line);
        this.o.log?.(line);
      }
    }
  }
}
