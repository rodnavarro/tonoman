// A vault read and written through Cloud's turn routes (docs/v2/contract.md, "Vault refresh"). The worker keeps NO copy of a vault: for one refresh it
// builds a temporary git folder from the vault's files, lets the refresh read it, and deletes it, also when the refresh fails. `refreshBrain`
// (src/brains/refresh.ts) is the same code as v1's; it only needs a folder it can run `git` in, and a way to write files back.
//
// The revision of the vault is Cloud's: `GET .../files` answers it with the list, and a commit answers the new one. The refresh only compares it with
// itself (is the vault still as it was read?), so Cloud owns it and nothing here works it out.
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { BrainRef, FilesRequest, FilesResult } from "../../brains/store";

/** Where the temporary folders are made, and their name: the start-up sweep removes what a crash left. */
export const VAULT_TMP_PREFIX = "tonoman-vault-";

export interface VaultFile {
  path: string;
  /** Null for a file Cloud cannot size without fetching it: any file that is not a page, an `.order` file or a refresh file. */
  size: number | null;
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
  return p.split("/").every(safePart);
}

/** The names that Windows reserves for devices. A file of this name (with any extension) cannot be made there, or is a device. */
const WINDOWS_DEVICES = /^(con|prn|aux|nul|conin\$|conout\$|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3])$/i;

/** One part of a path. Refused: an empty part, `.`, `..`, `.git`; and the parts that a Windows worker would read as something else: a name that ends in a dot or a space
 *  (Windows drops it, so `a.` is `a`), a device name before the first dot (`con`, `NUL.txt`, `com1`, `CONIN$`, `COM\u00b9`), and the 8.3 short form of `.git` (`git~1`). */
function safePart(x: string): boolean {
  if (x === "" || x === "." || x === ".." || x.toLowerCase() === ".git") return false;
  if (x.endsWith(".") || x.endsWith(" ")) return false;
  if (WINDOWS_DEVICES.test(x.split(".")[0].trimEnd())) return false;
  if (/^git~\d+$/i.test(x)) return false;
  return true;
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
  const list = async (id: string): Promise<{ revision: string; files: VaultFile[] }> => {
    const r = await call("GET", `${vaultPath(id)}/files`);
    if (r.status !== 200 || !Array.isArray(r.json?.files)) throw new Error(`the vault's files could not be listed (${r.status})`);
    if (typeof r.json.revision !== "string" || !r.json.revision) throw new Error("Cloud did not say which revision of the vault this is");
    const files = (r.json.files as VaultFile[]).filter((x) => x && typeof x.path === "string" && typeof x.revision === "string" && safeVaultPath(x.path));
    return { revision: r.json.revision, files };
  };

  async function withCheckout<T>(b: BrainRef, fn: (dir: string, revision: string) => Promise<T>): Promise<T> {
    const { revision, files } = await list(b.id);
    const dir = await fs.mkdtemp(path.join(o.tmpRoot ?? os.tmpdir(), VAULT_TMP_PREFIX));
    try {
      const mine = new Map<string, string>();
      for (const file of files) {
        mine.set(file.path, file.revision);
        // The copy holds pages, `.order` files and the refresh's own files only. Any other file (a picture, a PDF) is read one at a time, when a turn asks for it.
        if (!/\.md$/i.test(file.path) && !/(^|\/)\.order$/.test(file.path) && !file.path.split("/").includes(".tonoman")) continue;
        if (file.size !== null && file.size > maxFile) continue;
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
      return await fn(dir, revision);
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
    // What the vault holds now, if nobody else writes: the files as they were, with ours at their new revision. The vault's revision is the commit's.
    const after = new Map(was);
    for (const x of r.json.files as { path: string; revision: string }[]) after.set(x.path, x.revision);
    known.set(req.brain.id, after);
    return { ok: true, paths: req.files.map((x) => x.path), sha: typeof r.json.revision === "string" ? r.json.revision : null };
  }

  /** The vault's revision now. */
  async function head(b: BrainRef): Promise<string | null> {
    try {
      return (await list(b.id)).revision;
    } catch {
      return null;
    }
  }

  return { withCheckout, writeFiles, head };
}
