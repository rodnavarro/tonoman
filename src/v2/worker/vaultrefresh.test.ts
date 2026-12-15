// The refresh of a vault as a job, against a fake of Cloud's vault routes (the same refreshBrain as v1, through the API store).
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { startFakeVault, type FakeVault } from "./fakevault";
import { runVaultRefresh, VaultRefreshError } from "./vaultrefresh";
import { VAULT_TMP_PREFIX } from "./vaultstore";

const TOKEN = "tt1.eyJ2IjoxfQ.c2lnbmF0dXJl";
let cloud: FakeVault;
let tmp: string;
beforeAll(async () => {
  cloud = await startFakeVault("v1");
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "vrefresh-"));
});
afterAll(async () => {
  await cloud.close();
  await fs.rm(tmp, { recursive: true, force: true });
});
beforeEach(() => {
  cloud.seen = [];
  cloud.commits = [];
  cloud.commitAnswer = null;
  cloud.vaults = [{ id: "v1", name: "Team vault", mode: "write", state: "active" }];
  cloud.files = {
    "index.md": { text: "# Home\nSee [Alpha](alpha.md) and [Beta](notes/beta.md).\n", revision: "r1" },
    "alpha.md": { text: "# Alpha\nAbout cats.\n", revision: "r2" },
    "notes/beta.md": { text: "# Beta\nAbout cats too.\n", revision: "r3" },
    "lonely.md": { text: "# Lonely\nNothing links here.\n", revision: "r4" },
  };
});
const payload = () => ({ vault: "v1", agent: "a1", turnToken: TOKEN, cloudApiUrl: cloud.url });
const leftovers = async () => (await fs.readdir(tmp)).filter((n) => n.startsWith(VAULT_TMP_PREFIX));

describe("a vault refresh job", () => {
  it("maps the vault and writes the refresh's own files under .tonoman/ in ONE commit; the result is what the index gets, not a page's text", async () => {
    const r = await runVaultRefresh({ tmpRoot: tmp }, payload());
    expect(cloud.commits).toHaveLength(1);
    const paths = cloud.commits[0].files.map((f) => f.path).sort();
    expect(paths).toEqual([".tonoman/index.md", ".tonoman/log.md", ".tonoman/orphans.md", ".tonoman/pages.json"]);
    expect(paths.every((p) => p.startsWith(".tonoman/"))).toBe(true); // no page is ever rewritten
    expect(cloud.files[".tonoman/orphans.md"].text).toMatch(/lonely/i);
    expect(r.vault).toBe("v1");
    expect(r.publish).toMatchObject({ state: "fresh", stats: expect.objectContaining({ links: 2 }) });
    expect(r.publish!.graph!.nodes.map((n) => n.id).sort()).toEqual(["alpha", "index", "lonely", "notes/beta"]);
    // titles and links only
    expect(JSON.stringify(r)).not.toContain("About cats");
    expect(JSON.stringify(r)).not.toContain(TOKEN);
    expect(await leftovers()).toEqual([]); // the temporary folder is gone
  });
  it("a second refresh of an unchanged vault bases each existing .tonoman file on its revision (the commit is accepted), and the pages are not asked of the model again", async () => {
    let asked = 0;
    const infer = async () => (asked++, JSON.stringify({ summary: "About cats.", tags: ["cats"] }));
    await runVaultRefresh({ tmpRoot: tmp, infer, available: async () => true }, payload());
    const first = asked;
    expect(first).toBeGreaterThan(0);
    cloud.commits = [];
    const before = new Set(Object.keys(cloud.files));
    await runVaultRefresh({ tmpRoot: tmp, infer, available: async () => true }, payload());
    expect(asked).toBe(first);
    expect(cloud.commits).toHaveLength(1);
    for (const f of cloud.commits[0].files) expect(Boolean(f.basedOn), f.path).toBe(before.has(f.path)); // a file that was there is based on its revision; a new one on nothing
  });
  it("pages that share a topic are connected and gathered in a hub, from what the model said", async () => {
    const infer = async () => JSON.stringify({ summary: "About cats.", tags: ["cats"] });
    const r = await runVaultRefresh({ tmpRoot: tmp, infer, available: async () => true }, payload());
    expect(Object.keys(cloud.files).some((p) => p.startsWith(".tonoman/hubs/"))).toBe(true);
    expect(r.publish!.stats!.topics).toBeGreaterThan(0);
  });
  it("the vault changed while the refresh worked (409): nothing is published as fresh, and the job says it goes again soon", async () => {
    cloud.commitAnswer = { status: 409, body: { error: "revision_changed", revisions: {} } };
    const r = await runVaultRefresh({ tmpRoot: tmp }, payload());
    expect(r.publish).toMatchObject({ state: "stale" });
    expect(r.again).toBe("soon");
    expect(await leftovers()).toEqual([]);
  });
  it("a refused write is a failed refresh with a plain detail", async () => {
    cloud.commitAnswer = { status: 403, body: { error: "read_only", message: "no" } };
    const r = await runVaultRefresh({ tmpRoot: tmp }, payload());
    expect(r.publish).toMatchObject({ state: "failed" });
  });
  it("an archived vault is not refreshed: no commit, nothing to publish", async () => {
    cloud.vaults[0].state = "archived";
    const r = await runVaultRefresh({ tmpRoot: tmp }, payload());
    expect(r).toEqual({ vault: "v1", publish: null, again: "never" });
    expect(cloud.commits).toHaveLength(0);
    expect(cloud.seen.some((s) => s.url.includes("/files"))).toBe(false);
  });
  it("a vault that the agent does not reach, or an item with no way to reach it, fails in plain words", async () => {
    cloud.vaults = [];
    await expect(runVaultRefresh({ tmpRoot: tmp }, payload())).rejects.toThrow(VaultRefreshError);
    await expect(runVaultRefresh({ tmpRoot: tmp }, { vault: "v1" })).rejects.toThrow(/no vault|no way/);
    await expect(runVaultRefresh({ tmpRoot: tmp }, { ...payload(), turnToken: undefined })).rejects.toThrow(VaultRefreshError);
  });
  it("the turn token is only in the Authorization header of each call", async () => {
    await runVaultRefresh({ tmpRoot: tmp }, payload());
    expect(cloud.seen.length).toBeGreaterThan(3);
    expect(cloud.seen.every((s) => s.auth === `Bearer ${TOKEN}`)).toBe(true);
    expect(cloud.seen.map((s) => s.url + s.body).join("\n")).not.toContain(TOKEN);
  });
});
