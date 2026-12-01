// `tonoman meeting-recap file` on a v2 worker (docs/v2/contract.md, "The recap in the vault"). Tonoman Cloud serves the vault: the worker runs no git and keeps no copy. The page and the transcript are
// filed in ONE commit through Cloud's turn vault routes, with the turn token of the tool call, the way Receipts files (receiptstool.ts): based on the revisions that were read, read and planned again
// ONCE when the vault changed (409 `revision_changed`), and who may write is Cloud's answer (the vault list says the mode). The files are built by `recapFilesFor` and `planRecapFiling`, the code
// of the v1 brain store: one implementation of the page.
import { planRecapFiling, type RecapFiling } from "../../brains/skillpublish";
import { candidatePagePaths, identityOf, isSameRecording, type Journal, type Recording } from "../../worker/recap";
import { ToolFailure } from "../../toolfailure";

export interface VaultInfo {
  id: string;
  name?: string;
  kind?: string;
  mode?: string;
  own?: boolean;
  state?: string;
}
export interface RecapVaultSetting {
  /** The `brain` the skill's settings name: a vault id or a vault name. */
  named?: string;
  /** The ids of the agent's second brains, in the order the roster gives them. */
  secondbrainIds?: string[];
}

/** How the vault is chosen, in the words a log line uses. */
export type VaultChoice = "the vault the skill names" | "the agent's second brain" | "the person's own vault";

/** The vault a recap goes into, and which rule chose it: the one the skill names; else the agent's second brain; else the person's own personal vault. A name that is not reachable is NOT replaced by another vault. */
export function chooseVault(vaults: VaultInfo[], s: RecapVaultSetting): { vault?: VaultInfo; by: VaultChoice } {
  const named = s.named?.trim();
  if (named) return { vault: vaults.find((v) => v.id === named) ?? vaults.find((v) => (v.name ?? "").toLowerCase() === named.toLowerCase()), by: "the vault the skill names" };
  for (const id of s.secondbrainIds ?? []) {
    const v = vaults.find((x) => x.id === id);
    if (v) return { vault: v, by: "the agent's second brain" };
  }
  return { vault: vaults.find((v) => v.kind === "personal" && v.own), by: "the person's own vault" };
}

export function pickVault(vaults: VaultInfo[], s: RecapVaultSetting): VaultInfo | undefined {
  return chooseVault(vaults, s).vault;
}

const MAX_READ_BYTES = 25 * 1024 * 1024;

export function createRecapVault(o: { api: () => string | undefined; token: () => string | undefined; fetchFn?: typeof fetch }) {
  const f = o.fetchFn ?? fetch;

  async function cloud(path: string, post?: unknown): Promise<{ status: number; json: any }> {
    const base = (o.api() ?? "").replace(/\/+$/, "");
    let r: Response;
    try {
      r = await f(base + path, {
        method: post === undefined ? "GET" : "POST",
        headers: { authorization: `Bearer ${o.token()}`, ...(post === undefined ? {} : { "content-type": "application/json" }) },
        body: post === undefined ? undefined : JSON.stringify(post),
        signal: AbortSignal.timeout(60_000),
      });
    } catch (e) {
      // The system code (also in `cause`) names the class; the address is never in what is told.
      throw new ToolFailure("vault_unreachable", (e as Error).name);
    }
    if (Number(r.headers.get("content-length") ?? 0) > Math.ceil(MAX_READ_BYTES / 3) * 4 + 65_536) {
      await r.body?.cancel().catch(() => {});
      throw new ToolFailure("too_large");
    }
    let json: unknown = null;
    try {
      json = await r.json();
    } catch {
      json = null;
    }
    return { status: r.status, json };
  }
  const fileUrl = (id: string, p: string) => `/v1/turn/vaults/${encodeURIComponent(id)}/files/${p.split("/").map(encodeURIComponent).join("/")}`;

  /** Files the recap. Returns where it is; throws a `ToolFailure` whose class says what went wrong. */
  async function publish(setting: RecapVaultSetting, filing: RecapFiling): Promise<{ published: boolean; path: string; route: string }> {
    if (!o.api() || !o.token()) throw new ToolFailure("not_connected", "no turn token");
    const listed = await cloud("/v1/turn/vaults");
    if (listed.status !== 200 || !Array.isArray(listed.json?.vaults)) throw new ToolFailure("vault_unreachable", "vault list");
    const { vault, by } = chooseVault(listed.json.vaults as VaultInfo[], setting);
    if (!vault) throw new ToolFailure("write_refused", `${by} is not in this person's vault list`);
    if (vault.mode !== "write") throw new ToolFailure("write_refused", `${by} is chosen, but this person may not write to it (mode ${String(vault.mode)})`);
    // A person's own vault is `not_created` until its first save: the first commit makes it, and it has no files to ask for.
    if (vault.state && vault.state !== "active" && vault.state !== "not_created") throw new ToolFailure("not_connected", "vault not set up");

    // Worked out on the vault as it is NOW, written in one commit based on what was read. If the vault changed meanwhile (409), it is read and planned again ONCE.
    for (let attempt = 0; attempt < 2; attempt++) {
      const files = vault.state === "not_created" ? { status: 200, json: { files: [] as unknown[] } } : await cloud(`/v1/turn/vaults/${encodeURIComponent(vault.id)}/files`);
      if (files.status !== 200 || !Array.isArray(files.json?.files)) throw new ToolFailure("vault_unreachable", "file list");
      const revisionOf = new Map((files.json.files as { path: string; revision: string }[]).map((x) => [x.path, x.revision]));
      const read = async (p: string): Promise<string | undefined> => {
        if (!revisionOf.has(p)) return undefined;
        const r = await cloud(fileUrl(vault.id, p));
        if (r.status !== 200 || typeof r.json?.base64 !== "string") throw new ToolFailure("vault_unreachable", "file read");
        if (r.json.base64.length > Math.ceil(MAX_READ_BYTES / 3) * 4 + 4) throw new ToolFailure("too_large");
        return Buffer.from(r.json.base64, "base64").toString("utf8");
      };
      const plan = await planRecapFiling(filing, read);
      if (plan.unchanged) return { published: false, path: plan.page, route: plan.route };
      const commit = await cloud(`/v1/turn/vaults/${encodeURIComponent(vault.id)}/commit`, {
        message: `Meeting recap: ${filing.rec.title} (${filing.rec.stamp})`,
        files: plan.files.map((w) => ({ path: w.path, text: w.content, ...(revisionOf.has(w.path) ? { basedOn: revisionOf.get(w.path) } : {}) })),
      });
      if (commit.status === 200) return { published: true, path: plan.page, route: plan.route };
      if (commit.status === 409 && commit.json?.error === "revision_changed") continue;
      if (commit.status === 403) throw new ToolFailure("write_refused", "commit refused");
      throw new ToolFailure("vault_unreachable", `commit ${commit.status}`);
    }
    throw new ToolFailure("conflict", "vault changed twice");
  }

  /** Which of these recordings have NOT been filed yet, asked of the vault (the v1 flow asks a checkout). A vault that cannot be read says so (it throws): it is never taken for "nothing filed", which would transcribe every recording again. */
  async function unpublished(setting: RecapVaultSetting, recs: Recording[], floorMs: number, journal?: Journal): Promise<Recording[]> {
    const wanted = recs.filter((r) => r.startTime >= floorMs);
    if (!wanted.length) return [];
    if (!o.api() || !o.token()) throw new ToolFailure("not_connected", "no turn token");
    const listed = await cloud("/v1/turn/vaults");
    if (listed.status !== 200 || !Array.isArray(listed.json?.vaults)) throw new ToolFailure("vault_unreachable", "vault list");
    const { vault, by } = chooseVault(listed.json.vaults as VaultInfo[], setting);
    if (!vault) throw new ToolFailure("write_refused", `${by} is not in this person's vault list`);
    // A vault that is not created yet has nothing filed.
    if (vault.state === "not_created") return wanted;
    const files = await cloud(`/v1/turn/vaults/${encodeURIComponent(vault.id)}/files`);
    if (files.status !== 200 || !Array.isArray(files.json?.files)) throw new ToolFailure("vault_unreachable", "file list");
    const paths = (files.json.files as { path: string }[]).map((x) => x.path);
    const out: Recording[] = [];
    for (const rec of wanted) {
      let filed = false;
      for (const p of candidatePagePaths(paths, rec, journal)) {
        const r = await cloud(fileUrl(vault.id, p));
        if (r.status !== 200 || typeof r.json?.base64 !== "string") throw new ToolFailure("vault_unreachable", "file read");
        if (isSameRecording(identityOf(Buffer.from(r.json.base64, "base64").toString("utf8")), rec)) {
          filed = true;
          break;
        }
      }
      if (!filed) out.push(rec);
    }
    return out;
  }

  return { publish, unpublished };
}
