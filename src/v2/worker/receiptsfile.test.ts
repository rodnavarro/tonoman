// `tonoman receipts file` in a v2 turn (docs/v2/contract.md, "Receipts of a turn"): the document the person sent is read from the worker's own disk by NAME from the turn's own list, checked, planned
// with the same code as the v1 broker, and written to the vault in ONE commit (the evidence as base64, and the ledger row) through Tonoman Cloud's turn routes. Fake Cloud vault, real files.
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { startFakeVault, type FakeVault } from "./fakevault";
import { createReceiptsTool } from "./receiptstool";
import { LEDGER_HEADER } from "../../receipts/receipts";

const TT = "tt1.eyJ2IjoxfQ.c2ln";
const posix = process.platform !== "win32";
let vault: FakeVault;
let dir: string;
const PHOTO = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0, 255, 254, 10, 13]); // bytes that are not text
const fields = { vendor: "Acme Co", date: "2026-03-05", amount: "12.50", category: "meals", entity: "Acme LLC", file: "lunch.jpg" };
const nl = String.fromCharCode(10);
/** A Stats with some fields changed, keeping its methods (isFile ...). */
const withStat = (s: object, over: Record<string, unknown>) => Object.assign(Object.create(Object.getPrototypeOf(s)), s, over);

beforeEach(async () => {
  vault = await startFakeVault("v-fin");
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "receipts-"));
  await fs.writeFile(path.join(dir, "lunch.jpg"), PHOTO);
});
afterEach(async () => {
  vi.restoreAllMocks(); // a spy on fs.open must never reach the next test
  await vault.close();
  await fs.rm(dir, { recursive: true, force: true });
});

const tool = (o: { maxLedgerBytes?: number; fetchFn?: typeof fetch; files?: string[]; maxFileBytes?: number; receipts?: { brainId: string; entities?: string[] } | undefined } = {}) =>
  createReceiptsTool({
    receiptsOf: () => ("receipts" in o ? o.receipts : { brainId: "v-fin", entities: ["Acme LLC"] }),
    api: () => vault.url,
    token: () => TT,
    now: () => new Date("2026-12-01T00:00:00Z"),
    turnFiles: () => o.files ?? [path.join(dir, "lunch.jpg")],
    ...(o.maxFileBytes ? { maxFileBytes: o.maxFileBytes } : {}),
    ...(o.fetchFn ? { fetchFn: o.fetchFn } : {}),
    ...(o.maxLedgerBytes ? { maxLedgerBytes: o.maxLedgerBytes } : {}),
  });
const file = (t: ReturnType<typeof tool>, body: Record<string, unknown> = {}) => t("g-ana", "UANA", "file", { ...fields, ...body });

describe("receipts file", () => {
  it("one commit holds the evidence (the exact bytes, as base64) and the ledger with its new row; the answer says what was filed", async () => {
    const r = await file(tool());
    expect(r.status).toBe(200);
    expect(r.text).toMatch(/^Filed: Acme Co/);
    expect(vault.commits).toHaveLength(1);
    const c = vault.commits[0];
    expect(c.message).toBe("finances: 2026-03-05 Acme Co 12.50 (meals)");
    const evidence = c.files.find((x) => x.path.includes("/evidence/"))!;
    expect(evidence.path).toMatch(/^2026\/evidence\/expenses\/meals\/2026\/2026-03-05_acme-co_12\.50_receipt\.jpg$/);
    expect(Buffer.from(evidence.base64!, "base64").equals(PHOTO)).toBe(true);
    expect(evidence.text).toBeUndefined(); // exactly one of text and base64
    const ledger = c.files.find((x) => x.path === "2026/spreadsheet/deductions_ledger.csv")!;
    expect(ledger.text).toContain(evidence.path);
    expect(ledger.text).toContain("Acme Co");
    expect(ledger.base64).toBeUndefined();
    expect(vault.seen.every((s) => s.auth === `Bearer ${TT}`)).toBe(true);
  });
  it("a ledger that is already there gets a new row and keeps the old ones; its commit is based on the revision that was read", async () => {
    const old = [LEDGER_HEADER, "captured,travel,5.00,Old,Acme LLC,somewhere,,,", ""].join(nl);
    vault.files["2026/spreadsheet/deductions_ledger.csv"] = { text: old, revision: "L1" };
    await file(tool());
    const ledger = vault.commits[0].files.find((x) => x.path.endsWith("deductions_ledger.csv"))!;
    expect(ledger.text!.startsWith(old.split(nl).slice(0, 2).join(nl))).toBe(true);
    expect(ledger.text!.split(nl).filter(Boolean)).toHaveLength(3);
    expect(ledger.basedOn).toBe("L1");
    expect(vault.commits[0].files.find((x) => x.path.includes("/evidence/"))!.basedOn).toBeUndefined(); // a new file has no revision
  });
  it("who may file is Cloud's answer: a vault that is read only, or not in the person's list, or not set up, is refused and nothing is written", async () => {
    vault.vaults = [{ id: "v-fin", name: "Finances", mode: "read", state: "active" }];
    expect((await file(tool())).status).toBe(403);
    vault.vaults = [{ id: "v-other", name: "Other", mode: "write", state: "active" }];
    expect((await file(tool())).status).toBe(403);
    vault.vaults = [{ id: "v-fin", name: "Finances", mode: "write", state: "pending" }];
    expect((await file(tool())).status).toBe(409);
    expect(vault.commits).toHaveLength(0);
  });
  it("the agent cannot choose where it files: a vault, a path, a ledger or a folder in the request is ignored", async () => {
    vault.vaults = [...vault.vaults, { id: "v-other", name: "Other", mode: "write", state: "active" }];
    const r = await file(tool(), { vault: "v-other", brain: "v-other", brainId: "v-other", path: "../../etc/x", dir: "somewhere", ledger: "evil.csv", evidence: "evil.jpg", stem: "evil", year: undefined });
    expect(r.status).toBe(200);
    expect(vault.seen.every((s) => !s.url.includes("v-other"))).toBe(true);
    expect(vault.commits).toHaveLength(1);
    expect(vault.commits[0].files.map((x) => x.path).sort()).toEqual(["2026/evidence/expenses/meals/2026/2026-03-05_acme-co_12.50_receipt.jpg", "2026/spreadsheet/deductions_ledger.csv"]);
  });
  it("a file listing that fails is 502, 'not filed', and nothing is written", async () => {
    const down = tool({ fetchFn: (async (u: string, init?: RequestInit) => (/\/files$/.test(String(u)) ? new Response("no", { status: 500 }) : fetch(u, init))) as typeof fetch });
    const r = await file(down);
    expect(r.status).toBe(502);
    expect(r.text).toMatch(/^Not filed/);
    expect(r.text).not.toMatch(/tt1\.|v-fin/);
    expect(vault.commits).toHaveLength(0);
  });
  it("an answer that says it is huge is refused before it is parsed (413), and nothing is written", async () => {
    const huge = tool({ maxLedgerBytes: 1000, fetchFn: (async (u: string, init?: RequestInit) => (/\/files$/.test(String(u)) ? new Response("{}", { status: 200, headers: { "content-length": "999999999" } }) : fetch(u, init))) as typeof fetch });
    const r = await file(huge);
    expect(r.status).toBe(413);
    expect(r.text).toMatch(/^Not filed/);
    expect(vault.commits).toHaveLength(0);
  });
  it("a vault listing that fails is 502 and nothing is written", async () => {
    const down = tool({ fetchFn: (async (u: string, init?: RequestInit) => (/\/v1\/turn\/vaults$/.test(String(u)) ? new Response("no", { status: 500 }) : fetch(u, init))) as typeof fetch });
    const r = await file(down);
    expect(r.status).toBe(502);
    expect(vault.commits).toHaveLength(0);
  });
  it("a ledger larger than the cap is not read into the plan: not filed, said clearly, nothing written", async () => {
    vault.files["2026/spreadsheet/deductions_ledger.csv"] = { text: "x".repeat(5000), revision: "L1" };
    const r = await file(tool({ maxLedgerBytes: 1000 }));
    expect(r.status).toBe(413);
    expect(r.text).toMatch(/^Not filed/);
    expect(r.text).toMatch(/larger than/);
    expect(vault.commits).toHaveLength(0);
  });
  it("an agent without Receipts is refused before Cloud is asked", async () => {
    expect((await file(tool({ receipts: undefined }))).status).toBe(403);
    expect(vault.seen).toHaveLength(0);
  });
  it("the document is found by NAME in the turn's own list: a name that is not in it, a path, a name with a folder, an agent-made path: refused (403), nothing read", async () => {
    await fs.writeFile(path.join(dir, "secret.jpg"), PHOTO); // on the disk, but not sent in this turn
    for (const name of ["secret.jpg", "../lunch.jpg", "/etc/passwd", path.join(dir, "lunch.jpg"), "sub/lunch.jpg", "sub" + String.fromCharCode(92) + "lunch.jpg", "", "LUNCH.JPG"]) {
      const r = await file(tool(), { file: name });
      expect([400, 403], name).toContain(r.status);
      expect(r.text).not.toContain(dir);
    }
    expect(vault.commits).toHaveLength(0);
  });
  it("a name with a folder is refused, and the refusal says to pass the name only (#526)", async () => {
    const r = await file(tool(), { file: path.join(dir, "lunch.jpg") });
    expect(r.status).toBe(403);
    expect(r.text).toMatch(/name only/i);
    expect(r.text).toContain("lunch.jpg");
    expect(r.text).not.toContain(dir);
  });
  it.skipIf(!posix)("a link in the turn's list is not followed (the file must be a regular file)", async () => {
    await fs.writeFile(path.join(dir, "real.jpg"), PHOTO);
    await fs.symlink(path.join(dir, "real.jpg"), path.join(dir, "link.jpg"));
    const r = await file(tool({ files: [path.join(dir, "link.jpg")] }), { file: "link.jpg" });
    expect(r.status).toBe(403);
    expect(vault.commits).toHaveLength(0);
  });
  it("a file over the size limit, an empty one, and one that is not a document are refused with plain words (no path)", async () => {
    await fs.writeFile(path.join(dir, "big.jpg"), Buffer.alloc(2000, 1));
    const big = await file(tool({ files: [path.join(dir, "big.jpg")], maxFileBytes: 1000 }), { file: "big.jpg" });
    expect(big.status).toBe(413);
    await fs.writeFile(path.join(dir, "empty.jpg"), Buffer.alloc(0));
    expect((await file(tool({ files: [path.join(dir, "empty.jpg")] }), { file: "empty.jpg" })).status).toBe(422);
    await fs.writeFile(path.join(dir, "notes.txt"), "hi");
    const txt = await file(tool({ files: [path.join(dir, "notes.txt")] }), { file: "notes.txt" });
    expect(txt.status).toBe(422);
    for (const r of [big, txt]) expect(r.text).not.toContain(dir);
    expect(vault.commits).toHaveLength(0);
  });
  it("a receipt that is not complete is not filed, and the agent is told what to ask", async () => {
    const r = await file(tool(), { vendor: "" });
    expect(r.status).toBe(422);
    expect(r.text).toMatch(/^Not filed\./);
    expect((await file(tool(), { entity: "Not Mine Inc" })).status).toBe(422);
    expect(vault.commits).toHaveLength(0);
  });
  it("the same receipt again is 'already on file' and writes nothing", async () => {
    await file(tool());
    const again = await file(tool());
    expect(again.status).toBe(200);
    expect(again.text).toMatch(/^Already on file/);
    expect(vault.commits).toHaveLength(1);
  });
  it("another photo of a payment that was never filed is 409 and writes nothing", async () => {
    const r = await file(tool(), { extra: true });
    expect(r.status).toBe(409);
    expect(vault.commits).toHaveLength(0);
  });
  it("a commit that Cloud refuses because the vault changed (409) is read and planned again ONCE, and then it is filed", async () => {
    vault.commitAnswerOnce = { status: 409, body: { error: "revision_changed", message: "changed", revisions: {} } };
    const r = await file(tool());
    expect(r.status).toBe(200);
    expect(r.text).toMatch(/^Filed:/);
    expect(vault.seen.filter((s) => s.url.endsWith("/files") && s.method === "GET")).toHaveLength(2); // read twice
    expect(vault.commits).toHaveLength(1);
  });
  it("only `revision_changed` is read and planned again: any other 409 (a file that already exists with no basedOn, say) is not retried", async () => {
    vault.commitAnswer = { status: 409, body: { error: "already_exists", message: "a file is there" } };
    const r = await file(tool());
    expect(r.status).toBe(502);
    expect(r.text).toMatch(/^Not filed/);
    expect(vault.seen.filter((s) => s.method === "POST")).toHaveLength(1);
    expect(vault.seen.filter((s) => s.url.endsWith("/files") && s.method === "GET")).toHaveLength(1);
  });
  it("the file that was checked is the file that is read: if it changed between the check and the open (another size, another file), nothing is filed", async () => {
    const real = fs.open.bind(fs);
    const spy = vi.spyOn(fs, "open").mockImplementation((async (p: string, flags: string) => {
      const h = await real(p, flags);
      const stat = h.stat.bind(h);
      h.stat = (async (o?: unknown) => withStat(await stat(o as never), { size: PHOTO.length + 5 })) as never;
      return h;
    }) as never);
    try {
      const r = await file(tool());
      expect(r.status).toBe(403);
      expect(r.text).toMatch(/changed while it was being read/);
      expect(vault.commits).toHaveLength(0);
    } finally {
      spy.mockRestore();
    }
    // the same, with another inode (where the system gives one)
    const l = await fs.lstat(path.join(dir, "lunch.jpg"));
    if (l.ino) {
      // Not `ino + 1`: on Windows a file id can be above 2^53, where the +1 is lost in a number and the "other" inode is the same one.
      const fakeIno = Number(l.ino) === 1 ? 2 : 1;
      const spy2 = vi.spyOn(fs, "open").mockImplementation((async (p: string, flags: string) => {
        const h = await real(p, flags);
        const stat = h.stat.bind(h);
        h.stat = (async (o?: unknown) => withStat(await stat(o as never), { ino: fakeIno })) as never;
        return h;
      }) as never);
      try {
        expect((await file(tool())).status).toBe(403);
      } finally {
        spy2.mockRestore();
      }
    }
  });
  it("two turns at once: the files of one turn are not the files of the other (each call sees only the list of its own turn)", async () => {
    await fs.writeFile(path.join(dir, "b.jpg"), PHOTO);
    const a = tool({ files: [path.join(dir, "lunch.jpg")] });
    const b = tool({ files: [path.join(dir, "b.jpg")] });
    expect((await file(a, { file: "b.jpg" })).status).toBe(403); // turn A names turn B's file
    expect((await file(b, { file: "lunch.jpg" })).status).toBe(403);
    expect(vault.commits).toHaveLength(0);
    expect((await file(b, { file: "b.jpg" })).status).toBe(200);
  });
  it("a second 409 is not filed, try again: two attempts and no more", async () => {
    vault.commitAnswer = { status: 409, body: { error: "revision_changed", message: "changed", revisions: {} } };
    const r = await file(tool());
    expect(r.status).toBe(502);
    expect(r.text).toMatch(/^Not filed/);
    expect(r.text).toMatch(/try again/i);
    expect(vault.seen.filter((s) => s.method === "POST")).toHaveLength(2);
  });
  it("Cloud that refuses the write (403), fails (500) or is down: not filed, said plainly; no path, token or vault text", async () => {
    vault.commitAnswer = { status: 403, body: { error: "forbidden", message: "SECRET-VAULT-TEXT" } };
    const a = await file(tool());
    expect(a.status).toBe(403);
    vault.commitAnswer = { status: 500, body: { error: "boom", message: "SECRET-VAULT-TEXT" } };
    const b = await file(tool());
    expect(b.status).toBe(502);
    for (const r of [a, b]) {
      expect(r.text).toMatch(/Not filed/);
      expect(r.text).not.toMatch(/SECRET-VAULT-TEXT|tt1\./);
      expect(r.text).not.toContain(dir);
    }
  });
});
