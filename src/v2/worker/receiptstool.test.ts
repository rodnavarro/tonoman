// `tonoman receipts totals` in a v2 turn (docs/v2/contract.md, "Receipts of a turn"): the year's ledger is read from the vault through Tonoman Cloud's turn vault routes, with the turn
// token, and printed with the same function as the v1 broker. Against the fake Cloud vault of the worker's tests.
import { describe, it, expect, afterEach } from "vitest";
import { startFakeVault, type FakeVault } from "./fakevault";
import { createReceiptsTool } from "./receiptstool";
import { totalsText } from "../../receipts/receipts";

const TT = "tt1.eyJ2IjoxfQ.c2ln";
let vault: FakeVault | undefined;
afterEach(async () => void (await vault?.close()));

const LEDGER = ["status,category,amount", "filed,Meals,12.50", "filed,Travel,100", ""].join(String.fromCharCode(10));
async function setup(o: { receipts?: { brainId: string } | undefined; ledger?: string | null; mode?: string; state?: string } = {}) {
  vault = await startFakeVault("v-fin");
  if (o.mode || o.state) vault.vaults = [{ id: "v-fin", name: "Finances", mode: o.mode ?? "write", state: o.state ?? "active" }];
  if (o.ledger !== null) vault.files["2026/spreadsheet/deductions_ledger.csv"] = { text: o.ledger ?? LEDGER, revision: "r1" };
  const tool = createReceiptsTool({
    receiptsOf: (guid) => (guid === "g-ana" ? ("receipts" in o ? o.receipts : { brainId: "v-fin" }) : undefined),
    api: () => vault!.url,
    token: () => TT,
    now: () => new Date("2026-12-01T00:00:00Z"),
  });
  return tool;
}

describe("receipts totals", () => {
  it("the year's totals, from the ledger of the vault Receipts files into, read with the turn token; this year when none is asked", async () => {
    const tool = await setup();
    const r = await tool("g-ana", "UANA", "totals", {});
    expect(r).toEqual({ status: 200, text: totalsText("2026", LEDGER) });
    expect(vault!.seen.every((s) => s.auth === `Bearer ${TT}`)).toBe(true);
    expect(vault!.seen.map((s) => s.method + " " + s.url)).toEqual([
      "GET /v1/turn/vaults",
      "GET /v1/turn/vaults/v-fin/files",
      "GET /v1/turn/vaults/v-fin/files/2026/spreadsheet/deductions_ledger.csv",
    ]);
    expect((await tool("g-ana", "UANA", "totals", { year: "2026" })).status).toBe(200);
  });
  it("an agent that has not turned Receipts on, and a command that is not one, are refused", async () => {
    const off = await setup({ receipts: undefined });
    expect((await off("g-ana", "UANA", "totals", {})).status).toBe(403);
    expect((await off("g-nobody", "UANA", "totals", {})).status).toBe(403);
    expect(vault!.seen).toHaveLength(0); // Cloud was not asked
    const on = await setup();
    expect((await on("g-ana", "UANA", "other", {})).status).toBe(404);
  });
  it("a vault this person does not reach, or one that is not set up yet, is not read", async () => {
    const t = await setup({ receipts: { brainId: "v-someone-elses" } });
    expect((await t("g-ana", "UANA", "totals", {})).status).toBe(403);
    expect(vault!.seen.some((s) => s.url.includes("/files"))).toBe(false);
    const pending = await setup({ state: "pending" });
    expect((await pending("g-ana", "UANA", "totals", {})).status).toBe(409);
  });
  it("a read-only vault may still be read (totals need no write)", async () => {
    const t = await setup({ mode: "read" });
    expect((await t("g-ana", "UANA", "totals", {})).status).toBe(200);
  });
  it("a year that is not four digits is 400 and asks nothing of Cloud; a year with no ledger says so", async () => {
    const t = await setup({ ledger: null });
    expect((await t("g-ana", "UANA", "totals", { year: "2025x" })).status).toBe(400);
    expect(vault!.seen).toHaveLength(0);
    expect(await t("g-ana", "UANA", "totals", { year: "2025" })).toEqual({ status: 200, text: "No ledger for 2025 yet." });
  });
  it("a ledger that could not be read is 502 and gives no totals (it is not 'none')", async () => {
    await setup();
    // the list answers, and the file itself fails
    const tool = createReceiptsTool({
      receiptsOf: () => ({ brainId: "v-fin" }),
      api: () => vault!.url,
      token: () => TT,
      now: () => new Date("2026-12-01T00:00:00Z"),
      fetchFn: (async (url: string, init?: RequestInit) => (String(url).includes("/files/") ? new Response("no", { status: 500 }) : fetch(url, init))) as typeof fetch,
    });
    const r = await tool("g-ana", "UANA", "totals", {});
    expect(r.status).toBe(502);
    expect(r.text).toMatch(/could not be read/);
    expect(r.text).toMatch(/do not give totals/);
    expect(r.text).not.toContain(TT);
  });
  it("the agent cannot choose the vault or the path: a vault or a path in the request is ignored", async () => {
    const t = await setup();
    const r = await t("g-ana", "UANA", "totals", { vault: "v-other", brain: "v-other", path: "../x", year: "2026" });
    expect(r).toEqual({ status: 200, text: totalsText("2026", LEDGER) });
    expect(vault!.seen.every((s) => !s.url.includes("v-other") && !s.url.includes(".."))).toBe(true);
  });
  it("a file listing that fails is 502 and gives no totals", async () => {
    await setup();
    const tool = createReceiptsTool({
      receiptsOf: () => ({ brainId: "v-fin" }),
      api: () => vault!.url,
      token: () => TT,
      now: () => new Date("2026-12-01T00:00:00Z"),
      fetchFn: (async (url: string, init?: RequestInit) => (/\/files$/.test(String(url)) ? new Response("no", { status: 500 }) : fetch(url, init))) as typeof fetch,
    });
    const r = await tool("g-ana", "UANA", "totals", {});
    expect(r.status).toBe(502);
    expect(r.text).toMatch(/do not give totals/);
  });
  it("a vault listing that fails is 502 (not 200, not 'no ledger'), for totals", async () => {
    await setup();
    const tool = createReceiptsTool({
      receiptsOf: () => ({ brainId: "v-fin" }),
      api: () => vault!.url,
      token: () => TT,
      now: () => new Date("2026-12-01T00:00:00Z"),
      fetchFn: (async (url: string, init?: RequestInit) => (/\/v1\/turn\/vaults$/.test(String(url)) ? new Response("no", { status: 500 }) : fetch(url, init))) as typeof fetch,
    });
    const r = await tool("g-ana", "UANA", "totals", {});
    expect(r.status).toBe(502);
    expect(r.text).toMatch(/do not/);
  });
  it("a ledger larger than the cap is refused before it is decoded, with a clear error and no totals", async () => {
    await setup({ ledger: ["status,category,amount", "filed,Meals,12.50", ""].join(String.fromCharCode(10)).padEnd(5000, " ") });
    const tool = createReceiptsTool({ receiptsOf: () => ({ brainId: "v-fin" }), api: () => vault!.url, token: () => TT, now: () => new Date("2026-12-01T00:00:00Z"), maxLedgerBytes: 1000 });
    const r = await tool("g-ana", "UANA", "totals", {});
    expect(r.status).toBe(413);
    expect(r.text).toMatch(/larger than/);
    expect(r.text).toMatch(/do not give totals/);
    // under the cap it is read as before
    const ok = createReceiptsTool({ receiptsOf: () => ({ brainId: "v-fin" }), api: () => vault!.url, token: () => TT, now: () => new Date("2026-12-01T00:00:00Z"), maxLedgerBytes: 10_000 });
    expect((await ok("g-ana", "UANA", "totals", {})).status).toBe(200);
  });
  it("an answer that says it is huge is refused before it is parsed: 413, no totals", async () => {
    await setup();
    const tool = createReceiptsTool({
      receiptsOf: () => ({ brainId: "v-fin" }),
      api: () => vault!.url,
      token: () => TT,
      now: () => new Date("2026-12-01T00:00:00Z"),
      maxLedgerBytes: 1000,
      fetchFn: (async (url: string, init?: RequestInit) => (/\/files\//.test(String(url)) ? new Response("{}", { status: 200, headers: { "content-length": "999999999" } }) : fetch(url, init))) as typeof fetch,
    });
    const r = await tool("g-ana", "UANA", "totals", {});
    expect(r.status).toBe(413);
    expect(r.text).toMatch(/do not give totals/);
  });
  it("without a turn token or an address of Cloud there is nothing to ask: 401, and the text names no address", async () => {
    vault = await startFakeVault("v-fin");
    const tool = createReceiptsTool({ receiptsOf: () => ({ brainId: "v-fin" }), api: () => undefined, token: () => undefined });
    const r = await tool("g-ana", "UANA", "totals", {});
    expect(r.status).toBe(401);
    expect(vault.seen).toHaveLength(0);
  });
  it("Cloud that is down is 502 with plain words, no address", async () => {
    const tool = createReceiptsTool({ receiptsOf: () => ({ brainId: "v-fin" }), api: () => "http://127.0.0.1:1", token: () => TT });
    const r = await tool("g-ana", "UANA", "totals", {});
    expect(r.status).toBe(502);
    expect(r.text).not.toContain("127.0.0.1");
  });
});
