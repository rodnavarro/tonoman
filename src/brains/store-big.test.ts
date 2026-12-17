// A big brain (a wiki with many pages and a lot of pictures and video) must not fill the worker's disk (Cloud issue #558).
// The remote is made of generated data only, and serves partial clones (`uploadpack.allowFilter`), as a Git host does.
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import * as path from "node:path";
import { createStore, sparseLine, type BrainRef } from "./store";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const MB = 1024 * 1024;
let tmp: string;
let remote: string;
let brain: BrainRef;
const sh = (args: string[], cwd?: string) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], maxBuffer: 1 << 28 });
const size = (dir: string): number =>
  readdirSync(dir, { withFileTypes: true }).reduce((n, e) => n + (e.isDirectory() ? size(path.join(dir, e.name)) : statSync(path.join(dir, e.name)).size), 0);
const storeAt = (name: string) => createStore({ root: path.join(tmp, name), token: async () => "", fetchEveryMs: 0, log: () => {} });

beforeAll(() => {
  tmp = mkdtempSync(path.join(tmpdir(), "brains-big-"));
  const work = path.join(tmp, "work");
  remote = path.join(tmp, "remote.git");
  mkdirSync(path.join(work, "media"), { recursive: true });
  mkdirSync(path.join(work, "notes"), { recursive: true });
  sh(["init", "-q", "-b", "main"], work);
  sh(["config", "user.name", "t"], work);
  sh(["config", "user.email", "t@example.test"], work);
  writeFileSync(path.join(work, "log.md"), "# Log\n\n");
  for (let i = 0; i < 300; i++) writeFileSync(path.join(work, "notes", `page-${i}.md`), `# Page ${i}\n\ntext ${i}\n`);
  // Random bytes do not shrink in git's storage, as a video does not: 4 x 20 MB is 80 MB in the clone, if the clone takes them.
  for (let i = 0; i < 4; i++) writeFileSync(path.join(work, "media", `video-${i}.bin`), randomBytes(20 * MB));
  sh(["add", "-A"], work);
  sh(["commit", "-q", "-m", "first"], work);
  sh(["clone", "-q", "--bare", work, remote]);
  sh(["config", "uploadpack.allowFilter", "true"], remote);
  sh(["config", "uploadpack.allowAnySHA1InWant", "true"], remote);
  rmSync(work, { recursive: true, force: true });
  // A `file://` address: a plain path makes git copy the repository and ignore the filter.
  brain = { id: "b-big", tenant: "test-big", repoUrl: pathToFileURL(remote).href };
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("a big brain", () => {
  it("BRAIN-WORKSPACE a read clones without the file contents: the clone stays small", async () => {
    const s = storeAt("w1");
    expect((await s.read(brain, "notes/page-7.md"))?.content).toBe("# Page 7\n\ntext 7\n");
    expect(size(s.dirOf(brain))).toBeLessThan(30 * MB); // the 80 MB of video is not here
  });

  it("BRAIN-WORKSPACE a write puts only the page and the log on disk, and the commit keeps every file of the brain", async () => {
    const s = storeAt("w2");
    const r = await s.write({ brain, path: "notes/new-page.md", content: "# New\n", note: "Add a page", who: "Ann" });
    expect(r.ok).toBe(true);
    expect(size(s.dirOf(brain))).toBeLessThan(30 * MB);
    const tree = sh(["ls-tree", "-r", "--name-only", "main"], remote);
    expect(tree).toContain("notes/new-page.md");
    expect(tree).toContain("media/video-3.bin"); // not deleted by a commit made without the file on disk
    expect(tree.split("\n").filter((l) => l.startsWith("media/"))).toHaveLength(4);
  });

  it("BRAIN-WORKSPACE a filing of several files keeps every other file too", async () => {
    const s = storeAt("w3");
    const r = await s.writeFiles({ brain, files: [{ path: "notes/ledger.md", content: "a\n" }, { path: "notes/evidence.md", content: "b\n" }], note: "File it", who: "Ann" });
    expect(r.ok).toBe(true);
    const tree = sh(["ls-tree", "-r", "--name-only", "main"], remote);
    expect(tree).toContain("notes/ledger.md");
    expect(tree.split("\n").filter((l) => l.startsWith("media/"))).toHaveLength(4);
    expect(size(s.dirOf(brain))).toBeLessThan(30 * MB);
  });

  it("BRAIN-WORKSPACE list, pages and search fetch no picture or video: the clone stays small", async () => {
    const s = storeAt("w4");
    expect((await s.list(brain)).length).toBeGreaterThan(0);
    expect((await s.pages(brain, "notes")).total).toBeGreaterThan(0);
    const hits = await s.search(brain, "text 42");
    expect(hits.some((h) => h.path === "notes/page-42.md")).toBe(true);
    expect(size(s.dirOf(brain))).toBeLessThan(30 * MB);
  });

  it("a path with a wildcard is one name in the sparse set", () => {
    expect(sparseLine("a/b*c[1].md")).toBe("/a/b\\*c\\[1\\].md");
  });
});
