// `tonoman receipts` in a v2 turn (docs/v2/contract.md, "Receipts of a turn"). The v1 broker kept the ledger in a git vault it held; a v2 worker holds no vault. It reads the year's ledger
// through Tonoman Cloud's turn vault routes with the turn token of the tool call, and prints it with the same function as the broker (`totalsText`). Who may read is Cloud's answer: the vault must
// be in the list Cloud gives for this person.
import { totalsText } from "../../receipts/receipts";

type Answer = { status: number; text: string };

export function createReceiptsTool(o: {
  /** The agent's Receipts settings from its roster entry (`receiptsOf`): the vault it files into. Undefined when the skill is off. */
  receiptsOf: (agentGuid: string) => { brainId: string; entities?: string[] } | undefined;
  /** Tonoman Cloud's API address, and the turn token, of the tool call that is running. */
  api: () => string | undefined;
  token: () => string | undefined;
  now?: () => Date;
  fetchFn?: typeof fetch;
}) {
  const f = o.fetchFn ?? fetch;
  const now = o.now ?? (() => new Date());

  async function cloud(path: string): Promise<{ status: number; json: any }> {
    const base = (o.api() ?? "").replace(/\/+$/, "");
    const r = await f(base + path, { headers: { authorization: `Bearer ${o.token()}` }, signal: AbortSignal.timeout(30_000) });
    let json: unknown = null;
    try {
      json = await r.json();
    } catch {
      json = null;
    }
    return { status: r.status, json };
  }

  return async function call(agentGuid: string, _speaker: string, command: string, body: Record<string, unknown>): Promise<Answer> {
    const settings = o.receiptsOf(agentGuid);
    if (!settings) return { status: 403, text: "Receipts is not on for this agent, so `tonoman receipts` does nothing here." };
    if (command !== "totals") return { status: 404, text: `No command 'receipts ${command}'. See tonoman receipts --help.` };
    if (!o.api() || !o.token()) return { status: 401, text: "tonoman is not connected in this turn." };

    // This year only when none was asked for: "2025x" is a mistake to say, not this year's totals.
    const asked = body.year === undefined || body.year === null || body.year === "" ? undefined : String(body.year).trim();
    if (asked !== undefined && !/^\d{4}$/.test(asked)) return { status: 400, text: `"${asked}" is not a year. Ask for four digits, e.g. 2026.` };
    const year = asked ?? String(now().getFullYear());

    try {
      // The vault must be one this person reaches (Cloud lists only those).
      const vaults = await cloud("/v1/turn/vaults");
      if (vaults.status !== 200 || !Array.isArray(vaults.json?.vaults)) return { status: 502, text: "The vaults could not be listed just now. Say so; do not give totals." };
      const v = (vaults.json.vaults as { id: string; name?: string; state?: string }[]).find((x) => x.id === settings.brainId);
      if (!v) return { status: 403, text: "This person cannot read the vault Receipts files into. Nothing was read." };
      if (v.state && v.state !== "active") return { status: 409, text: `${v.name ?? "The vault"} has not been set up yet.` };

      const id = encodeURIComponent(settings.brainId);
      const wanted = `${year}/spreadsheet/deductions_ledger.csv`;
      const listed = await cloud(`/v1/turn/vaults/${id}/files`);
      if (listed.status !== 200 || !Array.isArray(listed.json?.files)) return { status: 502, text: `The ${year} ledger could not be read just now. Say so; do not give totals.` };
      if (!(listed.json.files as { path: string }[]).some((x) => x.path === wanted)) return { status: 200, text: `No ledger for ${year} yet.` };
      const file = await cloud(`/v1/turn/vaults/${id}/files/${wanted.split("/").map(encodeURIComponent).join("/")}`);
      if (file.status !== 200 || typeof file.json?.base64 !== "string") return { status: 502, text: `The ${year} ledger could not be read just now. Say so; do not give totals.` };
      return { status: 200, text: totalsText(year, Buffer.from(file.json.base64, "base64").toString("utf8")) };
    } catch {
      // No address, no token and no system text in what the agent is told.
      return { status: 502, text: `The ${year} ledger could not be read just now (Tonoman Cloud could not be reached). Say so; do not give totals.` };
    }
  };
}
