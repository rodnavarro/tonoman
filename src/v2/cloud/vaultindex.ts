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

const MAX_STATS = 50;
const MAX_NODES = 20_000;
const MAX_EDGES = 100_000;
const MAX_ID = 500;
const MAX_LABEL = 200;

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
  const stats = statsOf(p.stats);
  if (stats) body.stats = stats;
  const graph = graphOf(p.graph);
  if (graph) body.graph = graph;
  if (typeof p.detail === "string") body.detail = p.detail.slice(0, 500);
  if (Buffer.byteLength(JSON.stringify(body)) > MAX_INDEX_BYTES) return { body: null, again };
  return { body, again };
}

const isText = (v: unknown, max: number): v is string => typeof v === "string" && v.length <= max;
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Counts only: a value that is not a finite number is dropped, and so is any key past the first 50. */
function statsOf(v: unknown): Record<string, number> | undefined {
  if (!isObject(v)) return undefined;
  const out: Record<string, number> = {};
  for (const [k, n] of Object.entries(v)) {
    if (typeof n === "number" && Number.isFinite(n) && k.length <= 60 && Object.keys(out).length < MAX_STATS) out[k] = n;
  }
  return out;
}

/** The graph, rebuilt from its known shape. A node is its id, a label (a title), its folder, whether it is a stub and its degree; an edge is two ids and a kind.
 *  Every other key is dropped, so no text of a page can ride on a field the refresh did not mean. A graph that is not of this shape, or too big, is dropped whole. */
function graphOf(v: unknown): { nodes: unknown[]; edges: unknown[] } | undefined {
  if (!isObject(v) || !Array.isArray(v.nodes) || !Array.isArray(v.edges) || v.nodes.length > MAX_NODES || v.edges.length > MAX_EDGES) return undefined;
  const nodes = v.nodes.flatMap((n) =>
    isObject(n) && isText(n.id, MAX_ID)
      ? [{ id: n.id, label: typeof n.label === "string" ? n.label.slice(0, MAX_LABEL) : "", folder: isText(n.folder, MAX_ID) ? n.folder : "", stub: n.stub === true, degree: typeof n.degree === "number" && Number.isFinite(n.degree) ? n.degree : 0 }]
      : [],
  );
  const edges = v.edges.flatMap((e) =>
    isObject(e) && isText(e.source, MAX_ID) && isText(e.target, MAX_ID) && (e.kind === "hierarchy" || e.kind === "link" || e.kind === "related") ? [{ source: e.source, target: e.target, kind: e.kind }] : [],
  );
  return { nodes, edges };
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
