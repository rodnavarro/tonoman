// A vault read and written through Cloud's turn routes (docs/v2/contract.md, "Vault refresh"). The worker keeps NO copy of a vault: for one refresh it
// builds a temporary git folder from the vault's files, lets the refresh read it, and deletes it, also when the refresh fails. `refreshBrain`
// (src/brains/refresh.ts) is the same code as v1's; it only needs a folder it can run `git` in, and a way to write files back.
//
// The vault's own state has no single head revision here: Cloud gives each FILE the revision of the commit that last changed it. So the revision of a
// whole vault is a hash of every path and its revision. It is the same until any file changes, which is all the refresh asks of it.
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { BrainRef, FilesRequest, FilesResult } from "../../brains/store";

/** Where the temporary folders are made, and their name: the start-up sweep removes what a crash left. */
export const VAULT_TMP_PREFIX = "tonoman-vault-";

export interface VaultFile {
  path: string;
  size: number;
  revision: string;
}

export interface ApiVaultStoreOptions {
  /** Cloud's API base (`cloudApiUrl` of the work item). */
  apiUrl: string;
  /** The turn token. It is only ever sent in the Authorization header. */
  token: string;
  fetchFn?: typeof fetch;
  tmpRoot?: string;
  /** The most bytes of one file that is copied into the folder (a larger file is left out: the refresh reads pages). */
  maxFileBytes?: number;
}

const git = (cwd: string, args: string[]): Promise<void> =>
  new Promise((resolve, reject) =>
    execFile("git", ["-c", "user.name=Tonoman", "-c", "user.email=refresh@tonoman.invalid", "-c", "core.autocrlf=false", "-c", "commit.gpgsign=false", ...args], { cwd, windowsHide: true }, (e) => (e ? reject(new Error(`git ${args[0]} failed`)) : resolve())),
  );

/** A path from Cloud's list is written into a folder, so it is checked: inside the folder, no `.git`, no odd part. */
export function safeVaultPath(p: string): boolean {
  // No drive or stream (`C:`, `a:b`), no backslash, no control character, no more than 512 characters.
  // eslint-disable-next-line no-control-regex
  if (!p || p.length > 512 || p.startsWith("/") || p.includes("\\") || p.includes(":") || /[\u0000-\u001f\u007f]/.test(p)) return false;
  return !p.split("/").some((x) => x === "" || x === "." || x === ".." || x.toLowerCase() === ".git");
}

/** PURE: the revision of a whole vault from the revision of each file. */
export function vaultRevision(files: Pick<VaultFile, "path" | "revision">[]): string {
  const h = createHash("sha256");
  for (const f of [...files].sort((a, b) => (a.path < b.path ? -1 : 1))) h.update(`${f.path}\0${f.revision}\n`);
  return h.digest("hex").slice(0, 40);
}

export function createApiVaultStore(o: ApiVaultStoreOptions) {
  const f = o.fetchFn ?? fetch;
  const base = o.apiUrl.replace(/\/+$/, "");
  const maxFile = o.maxFileBytes ?? 5 * 1024 * 1024;
  /** What the last checkout of each vault held: the revision of each file, which a write is based on. */
  const known = new Map<string, Map<string, string>>();

  const call = async (method: string, p: string, body?: unknown): Promise<{ status: number; json: any }> => {
    const r = await f(base + p, {
      method,
      headers: { authorization: `Bearer ${o.token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    let json: unknown = null;
    try {
      json = await r.json();
    } catch {
      json = null;
    }
    return { status: r.status, json };
  };
  const vaultPath = (id: string) => `/v1/turn/vaults/${encodeURIComponent(id)}`;
  const list = async (id: string): Promise<VaultFile[]> => {
    const r = await call("GET", `${vaultPath(id)}/files`);
    if (r.status !== 200 || !Array.isArray(r.json?.files)) throw new Error(`the vault's files could not be listed (${r.status})`);
    return (r.json.files as VaultFile[]).filter((x) => x && typeof x.path === "string" && typeof x.revision === "string" && safeVaultPath(x.path));
  };

  async function withCheckout<T>(b: BrainRef, fn: (dir: string, revision: string) => Promise<T>): Promise<T> {
    const files = await list(b.id);
    const dir = await fs.mkdtemp(path.join(o.tmpRoot ?? os.tmpdir(), VAULT_TMP_PREFIX));
    try {
      const mine = new Map<string, string>();
      for (const file of files) {
        mine.set(file.path, file.revision);
        if (file.size > maxFile) continue;
        const r = await call("GET", `${vaultPath(b.id)}/files/${file.path.split("/").map(encodeURIComponent).join("/")}`);
        if (r.status !== 200 || typeof r.json?.base64 !== "string") throw new Error(`a file of the vault could not be read (${r.status})`);
        const dest = path.join(dir, ...file.path.split("/"));
        // Whatever the list says, a file is written inside the folder.
        const rel = path.relative(dir, dest);
        if (rel.startsWith("..") || path.isAbsolute(rel)) throw new Error("a path of the vault is outside its folder");
        try {
          await fs.mkdir(path.dirname(dest), { recursive: true });
          await fs.writeFile(dest, Buffer.from(r.json.base64, "base64"), { flag: "wx" });
        } catch {
          // A file and a folder with one name, or a name twice. The system's own message holds a path of this machine: it is not passed on.
          throw new Error("the vault has a file and a folder of the same name, or a name twice");
        }
      }
      known.set(b.id, mine);
      await git(dir, ["init", "-q"]);
      await git(dir, ["add", "-A", "-f"]);
      await git(dir, ["commit", "-q", "--allow-empty", "-m", "snapshot"]);
      return await fn(dir, vaultRevision(files));
    } finally {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  /** One commit of all the files, each based on the revision it had when the vault was read. A file that changed since is refused by Cloud (409): the map of an older state must not land on a newer one. */
  async function writeFiles(req: FilesRequest): Promise<FilesResult> {
    const was = known.get(req.brain.id) ?? new Map<string, string>();
    const body = {
      message: req.note,
      files: req.files.map((x) => ({ path: x.path, text: typeof x.content === "string" ? x.content : x.content.toString("utf8"), ...(was.has(x.path) ? { basedOn: was.get(x.path) } : {}) })),
    };
    let r: { status: number; json: any };
    try {
      r = await call("POST", `${vaultPath(req.brain.id)}/commit`, body);
    } catch {
      return { ok: false, reason: "push-failed", detail: "Tonoman Cloud could not be reached" };
    }
    if (r.status === 409 && r.json?.error === "revision_changed") return { ok: false, reason: "superseded", detail: "the vault changed since it was read" };
    if (r.status !== 200 || !Array.isArray(r.json?.files)) return { ok: false, reason: r.status === 403 ? "not-allowed" : "push-failed", detail: typeof r.json?.message === "string" ? String(r.json.message).slice(0, 200) : `Cloud answered ${r.status}` };
    // What the vault holds now, if nobody else writes: the files as they were, with ours at their new revision.
    const after = new Map(was);
    for (const x of r.json.files as { path: string; revision: string }[]) after.set(x.path, x.revision);
    known.set(req.brain.id, after);
    return { ok: true, paths: req.files.map((x) => x.path), sha: vaultRevision([...after].map(([p, revision]) => ({ path: p, revision }))) };
  }

  /** The vault's revision now. */
  async function head(b: BrainRef): Promise<string | null> {
    try {
      return vaultRevision(await list(b.id));
    } catch {
      return null;
    }
  }

  return { withCheckout, writeFiles, head };
}
