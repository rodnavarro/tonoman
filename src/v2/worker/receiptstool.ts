// `tonoman receipts` in a v2 turn (docs/v2/contract.md, "Receipts of a turn"). The v1 broker kept the ledger in a git vault it held; a v2 worker holds no vault. It reads and writes the vault
// through Tonoman Cloud's turn vault routes with the turn token of the tool call, and uses the same code as the broker: `totalsText`, `checkReceipt`, `planReceipt`, `reportOf`. Who may file is
// Cloud's answer: the vault must be in the list Cloud gives for this person (and, to file, with write mode). The worker never widens it.
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { blobIdOf, checkReceipt, documentTrouble, planReceipt, reportOf, totalsText, type FiledOutcome, type TreeReader } from "../../receipts/receipts";

type Answer = { status: number; text: string };
interface VaultFile {
  path: string;
  revision: string;
}

/** The most a document may be. A commit holds at most 25 MB decoded, with the ledger and the other files. */
const MAX_DOCUMENT_BYTES = 20 * 1024 * 1024;
/** The most of any one file that Cloud may send back to be read (the ledger, or an evidence file compared with a new photo): the cap of a commit, 25 MB decoded. */
const MAX_READ_BYTES = 25 * 1024 * 1024;

class TooBig extends Error {}
const sizeText = (n: number) => (n >= 1024 * 1024 ? `${Math.floor(n / 1024 / 1024)} MB` : `${n} bytes`);

export function createReceiptsTool(o: {
  /** The agent's Receipts settings from its roster entry (`receiptsOf`): the vault it files into. Undefined when the skill is off. */
  receiptsOf: (agentGuid: string) => { brainId: string; entities?: string[] } | undefined;
  /** Tonoman Cloud's API address, and the turn token, of the tool call that is running. */
  api: () => string | undefined;
  token: () => string | undefined;
  /** The files the person sent in THIS turn (made by the worker from the work item, never by the agent). A document is found in this list by its name. */
  turnFiles?: () => string[];
  maxFileBytes?: number;
  /** The most of a vault file (the ledger) that is read: refused by the size of its base64 text, before it is decoded. */
  maxLedgerBytes?: number;
  now?: () => Date;
  fetchFn?: typeof fetch;
}) {
  const f = o.fetchFn ?? fetch;
  const now = o.now ?? (() => new Date());
  const maxBytes = o.maxFileBytes ?? MAX_DOCUMENT_BYTES;
  const maxRead = o.maxLedgerBytes ?? MAX_READ_BYTES;
  /** The bytes of a vault file as Cloud sent them: its base64 text is measured BEFORE it is decoded. */
  const decode = (base64: string): Buffer => {
    if (base64.length > Math.ceil(maxRead / 3) * 4 + 4) throw new TooBig();
    return Buffer.from(base64, "base64");
  };

  async function cloud(p: string, post?: unknown): Promise<{ status: number; json: any }> {
    const base = (o.api() ?? "").replace(/\/+$/, "");
    const r = await f(base + p, {
      method: post === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${o.token()}`, ...(post === undefined ? {} : { "content-type": "application/json" }) },
      body: post === undefined ? undefined : JSON.stringify(post),
      signal: AbortSignal.timeout(60_000),
    });
    // An answer that says it is far larger than the cap is refused before it is read, let alone parsed (a base64 text is a third larger than its bytes).
    const said = Number(r.headers.get("content-length") ?? 0);
    if (said > Math.ceil(maxRead / 3) * 4 + 65_536) {
      await r.body?.cancel().catch(() => {});
      throw new TooBig();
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

  /** The vault Receipts files into, if this person reaches it (and, to file, may write to it). */
  async function vaultFor(brainId: string, need: "read" | "write", what: string): Promise<{ id: string } | Answer> {
    const vaults = await cloud("/v1/turn/vaults");
    if (vaults.status !== 200 || !Array.isArray(vaults.json?.vaults)) return { status: 502, text: "The vaults could not be listed just now. Say so; do not say anything was filed or give totals." };
    const v = (vaults.json.vaults as { id: string; name?: string; mode?: string; state?: string }[]).find((x) => x.id === brainId);
    if (!v || (need === "write" && v.mode !== "write")) return { status: 403, text: `This person cannot ${what} the vault Receipts files into. Nothing was ${need === "write" ? "written" : "read"}.` };
    if (v.state && v.state !== "active") return { status: 409, text: `${v.name ?? "The vault"} has not been set up yet.` };
    return { id: brainId };
  }

  async function listFiles(id: string): Promise<VaultFile[] | null> {
    const l = await cloud(`/v1/turn/vaults/${encodeURIComponent(id)}/files`);
    return l.status === 200 && Array.isArray(l.json?.files) ? (l.json.files as VaultFile[]) : null;
  }

  async function totals(settings: { brainId: string }, body: Record<string, unknown>): Promise<Answer> {
    // This year only when none was asked for: "2025x" is a mistake to say, not this year's totals.
    const asked = body.year === undefined || body.year === null || body.year === "" ? undefined : String(body.year).trim();
    if (asked !== undefined && !/^\d{4}$/.test(asked)) return { status: 400, text: `"${asked}" is not a year. Ask for four digits, e.g. 2026.` };
    const year = asked ?? String(now().getFullYear());
    const v = await vaultFor(settings.brainId, "read", "read");
    if ("status" in v) return v;
    const wanted = `${year}/spreadsheet/deductions_ledger.csv`;
    const files = await listFiles(v.id);
    if (!files) return { status: 502, text: `The ${year} ledger could not be read just now. Say so; do not give totals.` };
    if (!files.some((x) => x.path === wanted)) return { status: 200, text: `No ledger for ${year} yet.` };
    const file = await cloud(fileUrl(v.id, wanted));
    if (file.status !== 200 || typeof file.json?.base64 !== "string") return { status: 502, text: `The ${year} ledger could not be read just now. Say so; do not give totals.` };
    let ledger: Buffer;
    try {
      ledger = decode(file.json.base64);
    } catch (e) {
      if (e instanceof TooBig) return { status: 413, text: `The ${year} ledger is larger than ${sizeText(maxRead)}, so it cannot be read here. Say so; do not give totals.` };
      throw e;
    }
    return { status: 200, text: totalsText(year, ledger.toString("utf8")) };
  }

  /** The bytes of a document the person sent in this turn: found by its NAME in the turn's own list, a regular file (not a link), no larger than the limit, read once. Nothing the agent names as a path is opened. */
  async function document(named: unknown): Promise<{ bytes: Buffer; name: string } | Answer> {
    if (typeof named !== "string" || !named.trim()) return { status: 400, text: "Name the attached file (--file <name>)." };
    const name = named.trim();
    const mine = /[\\/]/.test(name) ? undefined : (o.turnFiles?.() ?? []).find((p) => path.basename(p) === name);
    if (!mine) {
      const plain = path.basename(name.replace(/\\/g, "/"));
      const hint = /[\\/]/.test(name) && plain ? ` Pass the name only, no folder: --file ${plain}.` : "";
      return { status: 403, text: `That is not a file the person sent in this conversation. Only a file they sent can be filed.${hint}` };
    }
    let fh: fs.FileHandle | undefined;
    try {
      const l = await fs.lstat(mine);
      if (!l.isFile() || l.isSymbolicLink()) return { status: 403, text: "That is not a file the person sent in this conversation. Only a file they sent can be filed." };
      if (l.size > maxBytes) return { status: 413, text: `That file is larger than ${Math.floor(maxBytes / 1024 / 1024)} MB. Nothing was filed.` };
      fh = await fs.open(mine, "r");
      const s = await fh.stat();
      // The file that was checked is the file that is read: not one swapped in between.
      if (!s.isFile() || s.size !== l.size || (l.ino && s.ino !== l.ino) || s.dev !== l.dev) return { status: 403, text: "That file changed while it was being read. Nothing was filed." };
      const bytes = Buffer.alloc(s.size);
      const { bytesRead } = await fh.read(bytes, 0, s.size, 0);
      return { bytes: bytes.subarray(0, bytesRead), name };
    } catch {
      return { status: 403, text: "That file could not be read. Nothing was filed." };
    } finally {
      await fh?.close().catch(() => {});
    }
  }

  async function fileReceipt(settings: { brainId: string; entities?: string[] }, body: Record<string, unknown>): Promise<Answer> {
    const v = await vaultFor(settings.brainId, "write", "file into");
    if ("status" in v) return v;
    const doc = await document(body.file);
    if ("status" in doc) return doc;
    const trouble = documentTrouble(doc.name, doc.bytes);
    if (trouble) return { status: 422, text: `Not filed. ${trouble}` };
    const checked = checkReceipt(
      {
        vendor: String(body.vendor ?? ""),
        date: String(body.date ?? ""),
        amount: String(body.amount ?? ""),
        category: String(body.category ?? ""),
        entity: String(body.entity ?? ""),
        docType: typeof body.docType === "string" ? body.docType : undefined,
        year: typeof body.year === "string" ? body.year : undefined,
        note: typeof body.note === "string" ? body.note : undefined,
        extra: body.extra === true || body.extra === "true",
        fileName: doc.name,
      },
      settings.entities ?? [],
    );
    if (!checked.ok) return { status: 422, text: `Not filed. ${checked.ask}` };

    // Worked out on the vault as it is NOW, and written in one commit based on what was read. If the vault changed meanwhile (409), it is read and planned again ONCE.
    for (let attempt = 0; attempt < 2; attempt++) {
      const files = await listFiles(v.id);
      if (!files) return { status: 502, text: "Not filed: the vault could not be read just now. Say so; do not say it was filed." };
      const revisionOf = new Map(files.map((x) => [x.path, x.revision]));
      const tree: TreeReader = {
        list: async (folder) => files.map((x) => x.path).filter((p) => p.startsWith(folder + "/")),
        read: async (p) => {
          if (!revisionOf.has(p)) return null;
          const r = await cloud(fileUrl(v.id, p));
          if (r.status !== 200 || typeof r.json?.base64 !== "string") throw new Error("a file of the vault could not be read");
          return decode(r.json.base64).toString("utf8");
        },
        blobId: async (p) => {
          const r = await cloud(fileUrl(v.id, p));
          return r.status === 200 && typeof r.json?.base64 === "string" ? blobIdOf(decode(r.json.base64)) : null;
        },
      };
      let plan;
      try {
        plan = await planReceipt(checked.r, doc.bytes, tree);
      } catch (e) {
        if (e instanceof TooBig) return { status: 413, text: `Not filed: a file of the vault is larger than ${sizeText(maxRead)}, so it cannot be read here. Nothing was written.` };
        return { status: 502, text: "Not filed: the vault could not be read just now. Say so; do not say it was filed." };
      }
      if ("nothing" in plan) return outcomeAnswer(plan.nothing);
      const commit = await cloud(`/v1/turn/vaults/${encodeURIComponent(v.id)}/commit`, {
        message: checked.r.subject,
        files: plan.write.map((w) => ({
          path: w.path,
          ...(typeof w.content === "string" ? { text: w.content } : { base64: w.content.toString("base64") }),
          ...(revisionOf.has(w.path) ? { basedOn: revisionOf.get(w.path) } : {}),
        })),
      });
      if (commit.status === 200) return outcomeAnswer(plan.outcome);
      if (commit.status === 409 && commit.json?.error === "revision_changed") continue;
      if (commit.status === 403) return { status: 403, text: "Not filed: this person may not write to that vault. Say so; do not say it was filed." };
      return { status: 502, text: "Not filed: Tonoman Cloud could not save it just now. Say so; do not say it was filed." };
    }
    return { status: 502, text: "Not filed: the vault changed while it was being filed. Try again in a moment; do not say it was filed." };
  }

  /** What is said for a plan's outcome. Nothing written and the person has something to do: 409 (as the broker). */
  function outcomeAnswer(outcome: FiledOutcome): Answer {
    return { status: outcome.status === "no-original" || outcome.status === "ledger-broken" ? 409 : 200, text: reportOf(outcome) };
  }

  return async function call(agentGuid: string, _speaker: string, command: string, body: Record<string, unknown>): Promise<Answer> {
    const settings = o.receiptsOf(agentGuid);
    if (!settings) return { status: 403, text: "Receipts is not on for this agent, so `tonoman receipts` does nothing here." };
    if (command !== "totals" && command !== "file") return { status: 404, text: `No command 'receipts ${command}'. See tonoman receipts --help.` };
    if (!o.api() || !o.token()) return { status: 401, text: "tonoman is not connected in this turn." };
    try {
      return command === "totals" ? await totals(settings, body) : await fileReceipt(settings, body);
    } catch (e) {
      if (e instanceof TooBig) {
        return command === "totals"
          ? { status: 413, text: `The ledger is larger than ${sizeText(maxRead)}, so it cannot be read here. Say so; do not give totals.` }
          : { status: 413, text: `Not filed: a file of the vault is larger than ${sizeText(maxRead)}, so it cannot be read here. Nothing was written.` };
      }
      // No address, no token and no system text in what the agent is told.
      return command === "totals"
        ? { status: 502, text: "The ledger could not be read just now (Tonoman Cloud could not be reached). Say so; do not give totals." }
        : { status: 502, text: "Not filed: Tonoman Cloud could not be reached just now. Say so; do not say it was filed." };
    }
  };
}
