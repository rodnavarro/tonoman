// The refresh of a vault as a job (docs/v2/contract.md, "Vault refresh"). Cloud queues `vault_changed {vault}` for the pool; runtime-api makes a
// work item of it with a turn token (user "-", an agent that reaches the vault); this runs it. The logic is v1's `refreshBrain`, once: the map, the topics
// the local model finds, the files under `.tonoman/`. The vault is read through Cloud's turn routes into a temporary folder that is deleted after, and the
// files go back in ONE commit. The result of the job is what to publish to the index; runtime-api checks it and publishes it with the pool credential, which
// the worker never holds.
import { refreshBrain, type RefreshPublish } from "../../brains/refresh";
import type { LlmProvider } from "../../secondbrain/wiki-reindex/llm";
import { createApiVaultStore } from "./vaultstore";

export interface VaultRefreshPayload {
  vault?: string;
  agent?: string;
  turnToken?: string;
  cloudApiUrl?: string;
}

export interface VaultRefreshResult {
  /** The vault that was refreshed: runtime-api checks it is the vault of the item. */
  vault: string;
  /** What the index gets (state, revision, stats, the graph: titles and links, never the text of a page). Null when nothing is to be published. */
  publish: RefreshPublish | null;
  again?: "soon" | "later" | "never";
}

export interface VaultRefreshDeps {
  /** The local model (`TONOMAN_BRAIN_REFRESH_URL`). Without it the pages are mapped and not connected by topic. */
  provider?: LlmProvider;
  infer?: (system: string, user: string) => Promise<string>;
  available?: () => Promise<boolean>;
  fetchFn?: typeof fetch;
  tmpRoot?: string;
  log?: (s: string) => void;
}

/** A vault refresh that cannot run: said in plain words, without a token. */
export class VaultRefreshError extends Error {}

export async function runVaultRefresh(deps: VaultRefreshDeps, p: VaultRefreshPayload): Promise<VaultRefreshResult> {
  if (!p.vault || !p.turnToken || !p.cloudApiUrl) throw new VaultRefreshError("the work item has no vault, or no way to reach it");
  const f = deps.fetchFn ?? fetch;
  const list = await f(`${p.cloudApiUrl.replace(/\/+$/, "")}/v1/turn/vaults`, { headers: { authorization: `Bearer ${p.turnToken}` }, signal: AbortSignal.timeout(30_000) }).catch(() => null);
  const vaults = list?.ok ? ((await list.json().catch(() => null)) as { vaults?: { id: string; name: string; state?: string }[] } | null)?.vaults : undefined;
  const v = vaults?.find((x) => x.id === p.vault);
  if (!v) throw new VaultRefreshError("the vault is not one that this agent reaches");
  // An archived vault is not refreshed (BRAIN-ARCHIVED-ON-LEAVE); Cloud does not queue one, and a vault archived since is left alone.
  if (v.state && v.state !== "active") return { vault: p.vault, publish: null, again: "never" };

  const store = createApiVaultStore({ apiUrl: p.cloudApiUrl, token: p.turnToken, fetchFn: deps.fetchFn, tmpRoot: deps.tmpRoot });
  let last: RefreshPublish | null = null;
  const out = await refreshBrain(
    { store, provider: deps.provider, infer: deps.infer, available: deps.available, publish: async (_id, x) => void (last = x), log: deps.log ?? (() => {}) },
    { id: p.vault, tenant: "v2", repoUrl: "", name: v.name },
    v.name,
  );
  return { vault: p.vault, publish: last, ...(out.again ? { again: out.again } : {}) };
}
