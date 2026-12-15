// Two `receipts file` into the same vault at the same time (the second filer): each reads the ledger, plans a new row, and writes ONE commit based on the revisions it read. Cloud refuses the later one
// (`409 revision_changed`); it reads the vault again and plans again ONCE. No entry is lost, none is written twice. A real fake of Cloud's optimistic check (`strict`), and a barrier that makes both
// readers see the same old ledger before either writes.
import { describe, it, expect, afterEach, beforeEach } from "vitest";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { startFakeVault, type FakeVault } from "./fakevault";
import { createReceiptsTool } from "./receiptstool";
import { LEDGER_HEADER } from "../../receipts/receipts";

const TT = "tt1.eyJ2IjoxfQ.c2ln";
const nl = String.fromCharCode(10);
let vault: FakeVault;
let dir: string;
const LEDGER = "2026/spreadsheet/deductions_ledger.csv";
const fields = { vendor: "Acme Co", date: "2026-03-05", amount: "12.50", category: "meals", entity: "Acme LLC" };

beforeEach(async () => {
  vault = await startFakeVault("v-fin");
  vault.strict = true;
  vault.files[LEDGER] = { text: [LEDGER_HEADER, "captured,travel,5.00,Old,Acme LLC,somewhere,,,", ""].join(nl), revision: "L1" };
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "receipts-conc-"));
  await fs.writeFile(path.join(dir, "a.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]));
  await fs.writeFile(path.join(dir, "b.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 9, 8, 7]));
});
afterEach(async () => {
  await vault.close();
  await fs.rm(dir, { recursive: true, force: true });
});

/** A tool whose commit waits until `readers` file lists have been asked: both filers have then read the SAME old vault. */
function filers(readers: number, hold = () => true) {
  let lists = 0;
  let release!: () => void;
  const all = new Promise<void>((r) => (release = r));
  const fetchFn = (async (url: string, init?: RequestInit) => {
    const u = String(url);
    if (u.endsWith("/files") && init?.method !== "POST") {
      lists++;
      if (lists >= readers) release();
    }
    if (u.endsWith("/commit") && lists < readers && hold()) await all;
    return fetch(url, init);
  }) as typeof fetch;
  return createReceiptsTool({
    receiptsOf: () => ({ brainId: "v-fin", entities: ["Acme LLC"] }),
    api: () => vault.url,
    token: () => TT,
    now: () => new Date("2026-12-01T00:00:00Z"),
    turnFiles: () => [path.join(dir, "a.jpg"), path.join(dir, "b.jpg")],
    fetchFn,
  });
}
const rows = () => vault.files[LEDGER]!.text.split(nl).filter(Boolean).slice(1);
const listCalls = () => vault.seen.filter((s) => s.method === "GET" && s.url.endsWith("/files")).length;

describe("two filers at the same time", () => {
  it("two different receipts: the later one is refused once (409), reads the vault again and files: both rows are in the ledger, both pieces of evidence are there, nothing twice", async () => {
    const t = filers(2);
    const [a, b] = await Promise.all([
      t("g-ana", "UANA", "file", { ...fields, file: "a.jpg" }),
      t("g-ana", "UBEN", "file", { ...fields, amount: "20.00", date: "2026-03-06", file: "b.jpg" }),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(a.text + b.text).not.toMatch(/Not filed/);
    expect(vault.commits).toHaveLength(2); // one commit for each (the refused attempt is not a commit)
    const r = rows();
    expect(r).toHaveLength(3); // the old row and the two new ones
    expect(r.filter((x) => x.includes("12.50"))).toHaveLength(1);
    expect(r.filter((x) => x.includes("20.00"))).toHaveLength(1);
    expect(Object.keys(vault.files).filter((p) => p.includes("/evidence/"))).toHaveLength(2);
    expect(listCalls()).toBe(3); // 2 first reads, and 1 more read by the filer that was refused: ONE retry
  });
  it("the same receipt sent twice at once: it is filed ONCE; the second finds it already filed and says so (no double entry)", async () => {
    const t = filers(2);
    const [a, b] = await Promise.all([t("g-ana", "UANA", "file", { ...fields, file: "a.jpg" }), t("g-ana", "UANA", "file", { ...fields, file: "a.jpg" })]);
    expect([a.status, b.status].sort()).toEqual([200, 200]);
    expect(vault.commits).toHaveLength(1);
    expect(rows().filter((x) => x.includes("12.50"))).toHaveLength(1);
    expect(Object.keys(vault.files).filter((p) => p.includes("/evidence/"))).toHaveLength(1);
    expect([a.text, b.text].some((x) => /^Filed/.test(x))).toBe(true);
    expect([a.text, b.text].some((x) => /already/i.test(x))).toBe(true);
  });
  it("a vault that changes again under the retry is said, and nothing is written for that filer (it is not reported as filed)", async () => {
    const t = filers(2);
    // The vault changes under every attempt of the second filer: after its first refusal, another writer changes the ledger before its second commit.
    const real = vault.files[LEDGER];
    let touched = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).endsWith("/commit") && touched++ === 1) vault.files[LEDGER] = { ...real!, text: real!.text + "captured,travel,1.00,Other,Acme LLC,x,,," + nl, revision: "L-other" }; // between the retry's read and its commit
      return origFetch(url, init);
    }) as typeof fetch;
    try {
      const [a, b] = await Promise.all([t("g-ana", "UANA", "file", { ...fields, file: "a.jpg" }), t("g-ana", "UBEN", "file", { ...fields, amount: "20.00", date: "2026-03-06", file: "b.jpg" })]);
      const texts = [a, b];
      const refused = texts.filter((x) => x.status === 502);
      expect(refused.length).toBeGreaterThanOrEqual(1);
      expect(refused[0]!.text).toMatch(/changed while it was being filed/);
      expect(refused[0]!.text).toMatch(/do not say it was filed/);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
