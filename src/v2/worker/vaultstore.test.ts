// A vault through Cloud's turn routes, for the refresh job: files are read into a temporary git folder that is deleted after, and a write is ONE commit, each
// file based on the revision it was read at. The fake Cloud answers the shapes of the hub's V4 routes (files list, file by path, commit).
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createApiVaultStore, safeVaultPath, VAULT_TMP_PREFIX } from "./vaultstore";

const TOKEN = "tt1.eyJ2IjoxfQ.c2lnbmF0dXJl";
let cloud: Server;
let api = "";
let files: Record<string, { text: string; revision: string; size?: number | null }> = {};
let seen: { method: string; url: string; auth: string; body: string }[] = [];
let commitAnswer: { status: number; body: unknown } | null = null;
let head = "h0";
let withRevision = true;
let tmp: string;

beforeAll(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "vstore-"));
  cloud = createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => {
      seen.push({ method: req.method ?? "", url: req.url ?? "", auth: String(req.headers.authorization), body: b });
      const send = (status: number, body: unknown) => (res.writeHead(status, { "content-type": "application/json" }), res.end(JSON.stringify(body)));
      const u = req.url ?? "";
      if (req.method === "GET" && u === "/v1/turn/vaults/v1/files") return send(200, { ...(withRevision ? { revision: head } : {}), files: Object.entries(files).map(([p, f]) => ({ path: p, size: f.size === undefined ? f.text.length : f.size, revision: f.revision })) });
      const m = /^\/v1\/turn\/vaults\/v1\/files\/(.+)$/.exec(u);
      if (req.method === "GET" && m) {
        const p = m[1].split("/").map(decodeURIComponent).join("/");
        return files[p] ? send(200, { path: p, size: files[p].text.length, base64: Buffer.from(files[p].text).toString("base64"), revision: files[p].revision }) : send(404, { error: "not_found" });
      }
      if (req.method === "POST" && u === "/v1/turn/vaults/v1/commit") {
        if (commitAnswer) return send(commitAnswer.status, commitAnswer.body);
        const body = JSON.parse(b) as { files: { path: string; text: string }[] };
        head = "h-after-commit";
        for (const f of body.files) files[f.path] = { text: f.text, revision: "c-new" };
        return send(200, { revision: head, files: body.files.map((f) => ({ path: f.path, revision: "c-new" })) });
      }
      send(404, { error: "not_found" });
    });
  });
  await new Promise<void>((r) => cloud.listen(0, "127.0.0.1", r));
  api = `http://127.0.0.1:${(cloud.address() as AddressInfo).port}`;
});
afterAll(async () => {
  cloud.closeAllConnections();
  cloud.close();
  await fs.rm(tmp, { recursive: true, force: true });
});
beforeEach(() => {
  seen = [];
  commitAnswer = null;
  head = "h0";
  withRevision = true;
  files = {
    "index.md": { text: "# Home\n[a](a.md)\n", revision: "r1" },
    "notes/a.md": { text: "# A\n", revision: "r2" },
    "notes/.order": { text: "a\n", revision: "r3" },
    ".tonoman/pages.json": { text: "{}", revision: "r4" },
  };
});
const brain = { id: "v1", tenant: "t", repoUrl: "" };
const store = () => createApiVaultStore({ apiUrl: api, token: TOKEN, tmpRoot: tmp });
const leftovers = async () => (await fs.readdir(tmp)).filter((n) => n.startsWith(VAULT_TMP_PREFIX));

describe("the checkout", () => {
  it("builds a git folder of ALL the vault's files (.order and .tonoman too), hands its path and the vault's revision to the refresh, and deletes it after", async () => {
    let dirSeen = "";
    const r = await store().withCheckout(brain, async (dir, revision) => {
      dirSeen = dir;
      expect(await fs.readFile(path.join(dir, "notes/a.md"), "utf8")).toBe("# A\n");
      expect(await fs.readFile(path.join(dir, "notes/.order"), "utf8")).toBe("a\n");
      expect(await fs.readFile(path.join(dir, ".tonoman/pages.json"), "utf8")).toBe("{}");
      const { execFileSync } = await import("node:child_process");
      expect(execFileSync("git", ["ls-tree", "-r", "--name-only", "HEAD"], { cwd: dir, encoding: "utf8" }).split("\n").filter(Boolean).sort()).toEqual([".tonoman/pages.json", "index.md", "notes/.order", "notes/a.md"]);
      return revision;
    });
    expect(r).toBe("h0"); // Cloud's revision of the vault
    await expect(fs.stat(dirSeen)).rejects.toThrow();
    expect(await leftovers()).toEqual([]);
    // the token is only in the header
    expect(seen.every((s) => s.auth === `Bearer ${TOKEN}`)).toBe(true);
    expect(seen.map((s) => s.url + s.body).join(" ")).not.toContain(TOKEN);
  });
  it("the copy holds pages only: a picture of a big brain (Cloud gives it no size) is not copied, and is never asked for", async () => {
    files["media/photo.png"] = { text: "png bytes", revision: "r9", size: null };
    await store().withCheckout(brain, async (dir) => {
      const { execFileSync } = await import("node:child_process");
      expect(execFileSync("git", ["ls-tree", "-r", "--name-only", "HEAD"], { cwd: dir, encoding: "utf8" })).not.toContain("photo.png");
    });
    expect(seen.some((s) => s.url.includes("photo.png"))).toBe(false);
  });
  it("the folder is deleted also when the refresh throws, and when a file cannot be read", async () => {
    await expect(store().withCheckout(brain, async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(await leftovers()).toEqual([]);
    delete files["notes/a.md"]; // listed, then gone: the read answers 404 (the list is made first, so put it back in the list)
    files["gone.md"] = { text: "x", revision: "r9" };
    const s = store();
    const orig = files["gone.md"];
    // a file that is listed and cannot be read: make the list say so by removing it after listing
    let first = true;
    const f = (async (url: string, init?: RequestInit) => {
      if (first && String(url).endsWith("/files")) { first = false; const r = await fetch(url, init); setTimeout(() => delete files["gone.md"], 0); return r; }
      await new Promise((r) => setTimeout(r, 20));
      return fetch(url, init);
    }) as typeof fetch;
    void orig;
    await expect(createApiVaultStore({ apiUrl: api, token: TOKEN, tmpRoot: tmp, fetchFn: f }).withCheckout(brain, async () => 1)).rejects.toThrow(/could not be read/);
    void s;
    expect(await leftovers()).toEqual([]);
  });
  it("a hostile list: no path of it is asked for or written, nothing lands outside the temporary folder, and the good files are still read", async () => {
    const hostile = ["../evil1.md", "/tmp/evil2.md", "C:/evil3.md", "C:\\evil4.md", "//host/share/evil5.md", ".git/hooks/evil6", "a/.GIT/evil7", "a/b:evil8.md", "a/ctrl\u0001evil9.md", "..\\evil10.md"];
    for (const h of hostile) files[h] = { text: "pwned", revision: "rx" };
    await store().withCheckout(brain, async (dir) => {
      expect((await fs.readdir(dir)).sort()).toEqual([".git", ".tonoman", "index.md", "notes"]);
      expect(await fs.readFile(path.join(dir, "notes/a.md"), "utf8")).toBe("# A\n");
    });
    expect(seen.filter((s) => /evil/.test(decodeURIComponent(s.url))).length).toBe(0);
    for (const where of [tmp, path.dirname(tmp), path.join(tmp, "..", "..")]) expect((await fs.readdir(where).catch(() => [] as string[])).filter((x) => /evil/.test(x))).toEqual([]);
  });
  it("a file and a folder of the same name in the list fail the checkout in plain words, with no path in the message, and the folder is deleted", async () => {
    files["notes/a.md/b.md"] = { text: "i am under a file", revision: "rf" }; // and notes/a.md is a file
    const e = await store().withCheckout(brain, async () => 1).catch((x) => x as Error);
    expect(e).toBeInstanceOf(Error);
    expect(String(e.message)).toMatch(/same name/);
    expect(String(e.message)).not.toContain(tmp);
    expect(await leftovers()).toEqual([]);
  });
  it("a name twice in the list fails the checkout (the first file is not overwritten by the second)", async () => {
    const f = (async (url: string, init?: RequestInit) => {
      const r = await fetch(url, init);
      if (!String(url).endsWith("/files")) return r;
      const j = (await r.json()) as { revision: string; files: unknown[] };
      return new Response(JSON.stringify({ revision: j.revision, files: [...j.files, j.files[0]] }), { status: 200 });
    }) as typeof fetch;
    const e = await createApiVaultStore({ apiUrl: api, token: TOKEN, tmpRoot: tmp, fetchFn: f }).withCheckout(brain, async () => 1).catch((x) => x as Error);
    expect(String(e.message)).toMatch(/twice/);
    expect(await leftovers()).toEqual([]);
  });
  it("the revision of the vault is Cloud's own: the one that the list answers, the same until Cloud says another; a list with no revision is refused in plain words", async () => {
    expect(await store().withCheckout(brain, async (_d, r) => r)).toBe("h0");
    head = "h7";
    expect(await store().withCheckout(brain, async (_d, r) => r)).toBe("h7");
    files["notes/a.md"].revision = "r-other"; // a file's own revision does not make the vault's
    expect(await store().withCheckout(brain, async (_d, r) => r)).toBe("h7");
    withRevision = false;
    const e = await store().withCheckout(brain, async () => 1).catch((x) => x as Error);
    expect(String(e.message)).toMatch(/revision/);
    expect(await store().head(brain)).toBeNull();
    expect(await leftovers()).toEqual([]);
  });
  it("a part that Windows treats in its own way is refused: a name ending in a dot or a space, a device name (with or without an extension), the short form of .git", () => {
    const refused: Record<string, string[]> = {
      "ends in a dot": ["a.", "notes/page.", "notes./a.md", "a..", "x/y.md."],
      "ends in a space": ["a ", "notes/page.md ", "notes /a.md", "a  "],
      "a device name": ["CON", "con", "Con.txt", "notes/NUL.md", "prn.md", "AUX", "aux.tar.gz", "COM1", "com9.md", "LPT1", "lpt9.txt", "dir/COM5.x/a.md", "con .txt", "nul  .md", "CONIN$", "conout$", "CONIN$.txt", "a/CONOUT$.md", "COM\u00b9", "com\u00b2.md", "LPT\u00b3", "lpt\u00b9.txt", "dir/COM\u00b3.x/a.md"],
      "the short form of .git": ["GIT~1", "git~1", "a/Git~1/config", "GIT~2", "x/git~10"],
    };
    for (const [rule, paths] of Object.entries(refused)) for (const p of paths) expect(safeVaultPath(p), `${rule}: ${JSON.stringify(p)}`).toBe(false);
    // names that only look like these stay: a part is refused by its name, not by a piece of it
    for (const ok of ["console.md", "concat.md", "com10.md", "com0.md", "lpt.md", "auxiliary/a.md", "nullable.md", "gitignore.md", "git~x.md", "git-1/a.md", "a.b.c", "notes/con-tent.md", "prn1.md", ".con", "conin.md", "conin$x.md", "con$.md", "com\u00b9\u00b9.md", "com0\u00b9.md", "lpt\u2081.md", "a b.md", "my.notes/a.md"]) expect(safeVaultPath(ok), ok).toBe(true);
  });
  it("a path that could write outside the folder, or into .git, is never written", async () => {
    for (const bad of ["../x.md", "/etc/x", "a/../../x", ".git/config", "a/.GIT/x", "a\\b.md", "a//b.md", "C:/x.md", "c:x.md", "C:\\x.md", "//server/share/x.md", "a/b:c.md", "a/b\u0000c.md", "a\u001fb.md", "a\nb.md", "a/\u007fb.md", "x".repeat(600)]) expect(safeVaultPath(bad), JSON.stringify(bad)).toBe(false);
    for (const ok of ["a.md", "notes/a.md", ".tonoman/index.md", "notes/.order", ".github/x.md"]) expect(safeVaultPath(ok), ok).toBe(true);
    files["../evil.md"] = { text: "x", revision: "r8" };
    files[".git/config"] = { text: "x", revision: "r8" };
    await store().withCheckout(brain, async (dir) => {
      expect(await fs.readdir(dir)).not.toContain("evil.md");
      await expect(fs.stat(path.join(dir, "..", "evil.md"))).rejects.toThrow();
    });
    expect(seen.some((s) => s.url.includes("evil") || s.url.includes(".git"))).toBe(false); // not even asked for
  });
});

describe("the write", () => {
  it("is ONE commit with every file, each existing file based on the revision it was read at, a new file based on nothing, and the note as the message", async () => {
    const s = store();
    await s.withCheckout(brain, async () => 1);
    seen = [];
    const w = await s.writeFiles({ brain, files: [{ path: ".tonoman/pages.json", content: "{\"a\":1}" }, { path: ".tonoman/index.md", content: "# map" }], note: "Refresh: map", who: "Tonoman", system: true, basedOn: "x" });
    expect(w.ok).toBe(true);
    const posts = seen.filter((x) => x.method === "POST");
    expect(posts).toHaveLength(1);
    expect(JSON.parse(posts[0].body)).toEqual({ message: "Refresh: map", files: [{ path: ".tonoman/pages.json", text: "{\"a\":1}", basedOn: "r4" }, { path: ".tonoman/index.md", text: "# map" }] });
  });
  it("a file that changed since it was read (409 revision_changed) is 'superseded': the refresh goes again, it is not a failure", async () => {
    const s = store();
    await s.withCheckout(brain, async () => 1);
    commitAnswer = { status: 409, body: { error: "revision_changed", revisions: { ".tonoman/pages.json": "r99" } } };
    const w = await s.writeFiles({ brain, files: [{ path: ".tonoman/pages.json", content: "{}" }], note: "n", who: "Tonoman", system: true });
    expect(w).toMatchObject({ ok: false, reason: "superseded" });
  });
  it("another refusal or a fault is a failure with a short plain detail, and no token in it", async () => {
    const s = store();
    await s.withCheckout(brain, async () => 1);
    for (const [status, reason] of [[403, "not-allowed"], [500, "push-failed"], [413, "push-failed"]] as const) {
      commitAnswer = { status, body: { error: "x", message: "Not saved: the vault could not be opened" } };
      const w = await s.writeFiles({ brain, files: [{ path: ".tonoman/pages.json", content: "{}" }], note: "n", who: "Tonoman", system: true });
      expect(w, String(status)).toMatchObject({ ok: false, reason });
      expect(JSON.stringify(w)).not.toContain(TOKEN);
    }
  });
  it("head() is the revision that the write returned when nobody else wrote, and another when somebody did", async () => {
    const s = store();
    await s.withCheckout(brain, async () => 1);
    const w = await s.writeFiles({ brain, files: [{ path: ".tonoman/pages.json", content: "{\"n\":1}" }], note: "n", who: "Tonoman", system: true });
    expect(w.ok && w.sha).toBe("h-after-commit"); // the commit's own revision: Cloud's
    expect(w.ok && w.sha).toBe(await s.head(brain));
    head = "someone-else";
    expect(await s.head(brain)).not.toBe(w.ok && w.sha);
  });
});

describe("the start-up sweep", () => {
  it("removes an old vault folder that a stopped worker left (it holds a vault's files), with the job folders, and nothing else", async () => {
    const { sweepJobDirs } = await import("./job");
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "sweepv-"));
    const oldVault = path.join(root, `${VAULT_TMP_PREFIX}abc`);
    const freshVault = path.join(root, `${VAULT_TMP_PREFIX}def`);
    const other = path.join(root, "something-else");
    for (const d of [oldVault, freshVault, other]) await fs.mkdir(d);
    await fs.writeFile(path.join(oldVault, "page.md"), "secret page");
    const past = new Date(Date.now() - 3 * 3600_000);
    await fs.utimes(oldVault, past, past);
    await fs.utimes(other, past, past);
    expect(await sweepJobDirs(root, 3600_000)).toBe(1);
    await expect(fs.stat(oldVault)).rejects.toThrow();
    expect((await fs.stat(freshVault)).isDirectory()).toBe(true);
    expect((await fs.stat(other)).isDirectory()).toBe(true);
    await fs.rm(root, { recursive: true, force: true });
  });
  it("never goes outside the root: a link with the name of a vault folder is not followed, and what it points at is not deleted", async () => {
    const { sweepJobDirs } = await import("./job");
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "sweeplink-"));
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "sweepout-"));
    await fs.writeFile(path.join(outside, "keep.txt"), "do not delete");
    const link = path.join(root, `${VAULT_TMP_PREFIX}link`);
    try {
      await fs.symlink(outside, link, "junction");
    } catch {
      return; // links cannot be made on this machine
    }
    const past = new Date(Date.now() - 5 * 3600_000);
    await fs.lutimes(link, past, past).catch(() => {});
    await sweepJobDirs(root, 3600_000);
    expect(await fs.readFile(path.join(outside, "keep.txt"), "utf8")).toBe("do not delete");
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  });
});
