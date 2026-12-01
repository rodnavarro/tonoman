// The worker's tools in a v2 turn, end to end through the real runtime (docs/v2/contract.md, "Tools of a turn"): a real work item with a turn token, the real `createTurnRuntime`, the Claude
// runner's `run` replaced by a recorder that calls the loopback server as the `tonoman` command would, and a fake Tonoman Cloud for the connections. Nothing here reads the registry.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Runner } from "../../harness/claudecode";
import type { TurnEvent, TurnRequest } from "../../core/contracts";
import { createTurnRuntime } from "./runtime";
import { runTurnItem } from "./turns";
import type { RosterRow } from "./rosterrow";
import type { ApiClient, WorkItem } from "./client";
import { mintTurnToken } from "../turntoken";
import { startFakeVault } from "./fakevault";
import { promises as fsp } from "node:fs";
import * as os from "node:os";
import * as nodePath from "node:path";

vi.setConfig({ testTimeout: 30_000 });
let cloud: Server | undefined;
afterEach(() => {
  vi.restoreAllMocks();
  cloud?.closeAllConnections();
  cloud?.close();
  cloud = undefined;
});

const TOKEN = mintTurnToken("0123456789abcdef".repeat(4), { pool: "p1", agent: "g-ana", user: "UANA", turn: "w1", iat: 1_000_000, exp: Math.floor(Date.now() / 1000) + 600 });
const skill = (name: string, config: Record<string, unknown> = {}) => ({ id: name + "-id", name, instance: name, since: "2026-01-01T00:00:00.000Z", config, source: null, version: 1, bindings: {}, requires: [], scheduleEnabled: false });
const row = (skills: unknown[], extra: Record<string, unknown> = {}) =>
  ({ id: "g-ana", source: "cloud", config: { guid: "g-ana", name: "ana", channel: "slack", skills, ...extra, principals: [{ kind: "slack_user_id", value: "UANA", label: "Ana" }], botTokenRef: "registry:bot", appTokenRef: "registry:app" }, resolved: { botToken: "xoxb-test", appToken: "xapp-test" } }) as unknown as RosterRow;

async function fakeCloud() {
  const seen: { method: string; url: string; auth: string }[] = [];
  cloud = createServer((req, res) => {
    seen.push({ method: req.method ?? "", url: req.url ?? "", auth: String(req.headers.authorization) });
    res.writeHead(200, { "content-type": "application/json" });
    if (req.url?.startsWith("/v1/turn/connections?kind=plaud")) return res.end(JSON.stringify({ connections: [{ kind: "plaud", alias: "u-ana", label: "mine", scope: "mine", status: "connected" }, { kind: "plaud", alias: "u-team", label: "Team Plaud", scope: "shared", status: "connected" }] }));
    res.end("{}");
  });
  await new Promise<void>((r) => cloud!.listen(0, "127.0.0.1", r));
  return { api: `http://127.0.0.1:${(cloud.address() as AddressInfo).port}`, seen };
}

/** Runs one turn of agent g-ana; the runner's `run` calls the tool server with what the `tonoman` command would send, for each of `calls`. */
async function turn(skills: unknown[], api: string, calls: { group: string; command: string; body?: Record<string, unknown> }[], extra: Record<string, unknown> = {}, payloadExtra: Record<string, unknown> = {}) {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  const answers: { status: number; text: string }[] = [];
  const reqs: TurnRequest[] = [];
  vi.spyOn(Runner.prototype, "run").mockImplementation(async function* (req: TurnRequest): AsyncGenerator<TurnEvent> {
    reqs.push(req);
    const e = req.cli?.env;
    for (const c of calls) {
      if (!e?.TONOMAN_LOCAL_URL) {
        answers.push({ status: -1, text: "no local url" });
        continue;
      }
      const path = c.group === "web" ? "/web/fetch" : c.group === "receipts" ? `/receipts/${c.command}` : `/tool/${c.group}/${c.command}`;
      const r = await fetch(`${e.TONOMAN_LOCAL_URL}${path}`, { method: "POST", headers: { authorization: `Bearer ${e.TONOMAN_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(c.body ?? {}) });
      answers.push({ status: r.status, text: await r.text() });
    }
    yield { kind: "done", final: "ok", usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 } } as TurnEvent;
  });
  const client = { roster: async () => ({ version: 1, agents: [row(skills, extra)] }) } as unknown as ApiClient;
  const stop = new AbortController();
  const rt = await createTurnRuntime(client, stop.signal, () => {}, { inference: "bedrock", servesLogins: true });
  const item = { id: "w1", kind: "turn", attempt: 1, lease_until: "", payload: { agent: "g-ana", conversation: "C1", channel: "slack", user: "UANA", text: "hello", sessionKey: "C1#UANA", resume: false, gatewayToken: "gw.tok", turnToken: TOKEN, cloudApiUrl: api, ...payloadExtra } } as unknown as WorkItem;
  try {
    await runTurnItem(rt, item, { signal: new AbortController().signal, postEvents: async () => {} }, { inference: "bedrock", apiUrl: "http://api" });
  } finally {
    stop.abort();
  }
  return { answers, reqs };
}

describe("the worker's tools in a v2 turn", () => {
  it("an agent whose skills bring plaud: the turn's command is told where the tools are, and `plaud logins` lists what Tonoman Cloud lists for this person, asked with the turn token", async () => {
    const c = await fakeCloud();
    const { answers, reqs } = await turn([skill("meeting-recap")], c.api, [{ group: "plaud", command: "logins" }]);
    expect(reqs[0].cli?.env.TONOMAN_LOCAL_TOOLS).toBe("plaud,calendar,meeting-recap");
    expect(answers).toEqual([{ status: 200, text: "mine (your own)\nTeam Plaud (shared)" }]);
    // The context note asks once for the vault list and once for each kind of account (the same token); the tool's own `plaud logins` is the second plaud call.
    const urls = c.seen.map((s) => s.url).sort();
    expect(urls).toEqual(["/v1/turn/connections?kind=google", "/v1/turn/connections?kind=ics", "/v1/turn/connections?kind=plaud", "/v1/turn/connections?kind=plaud", "/v1/turn/vaults"]);
    expect(c.seen.every((s) => s.auth === `Bearer ${TOKEN}`)).toBe(true);
  });
  it("a group the agent's skills do not bring is refused by the server (403), even for a valid token of that turn", async () => {
    const c = await fakeCloud();
    const { answers, reqs } = await turn([skill("agenda-brief")], c.api, [{ group: "plaud", command: "logins" }, { group: "calendar", command: "list" }]);
    expect(reqs[0].cli?.env.TONOMAN_LOCAL_TOOLS).toBe("calendar");
    expect(answers[0].status).toBe(403);
    expect(c.seen.filter((s) => s.url.includes("kind=plaud"))).toHaveLength(1); // the context note's own question only: the refused tool made none
  });
  it("web fetch: an agent granted `web-fetch` has the web group, and the page is opened by the worker's own guarded fetch (a private address is refused: 422); an agent not granted it has 403", async () => {
    const c = await fakeCloud();
    const granted = await turn([], c.api, [{ group: "web", command: "fetch" }], { tools: ["web-fetch"] });
    expect(granted.reqs[0].cli?.env.TONOMAN_LOCAL_TOOLS).toBe("web");
    expect(granted.answers[0].status).toBe(400); // no --url: the tool answered
    const refused = await turn([], c.api, [{ group: "web", command: "fetch", body: { url: "http://127.0.0.1:1/" } }], { tools: ["web-fetch"] });
    expect(refused.answers[0].status).toBe(422);
    expect(refused.answers[0].text).toMatch(/^Not opened:/);
    const none = await turn([], c.api, [{ group: "web", command: "fetch" }], { tools: ["web-search"] });
    expect(none.answers[0].status).toBe(-1); // no group at all: the command is not even told where the server is
    const other = await turn([skill("agenda-brief")], c.api, [{ group: "web", command: "fetch" }], { tools: ["web-search"] });
    expect(other.answers[0].status).toBe(403); // has a server for its calendar, but not for the web
  });
  it("receipts: an agent with the Receipts skill has the receipts group, and `receipts totals` reads the ledger from the vault through Cloud with the turn token", async () => {
    const vault = await startFakeVault("v-fin");
    try {
      const year = String(new Date().getFullYear());
      vault.files[`${year}/spreadsheet/deductions_ledger.csv`] = { text: ["status,category,amount", "filed,Meals,12.50", ""].join(String.fromCharCode(10)), revision: "r1" };
      const { answers, reqs } = await turn([skill("receipts", { brain: "v-fin" })], vault.url, [{ group: "receipts", command: "totals" }]);
      expect(reqs[0].cli?.env.TONOMAN_LOCAL_TOOLS).toBe("receipts");
      expect(answers[0].status).toBe(200);
      expect(answers[0].text).toContain(`${year}: 1 entries, $12.50`);
      expect(vault.seen.every((s) => s.auth === `Bearer ${TOKEN}`)).toBe(true);
      const none = await turn([skill("agenda-brief")], vault.url, [{ group: "receipts", command: "totals" }]);
      expect(none.answers[0].status).toBe(403);
    } finally {
      await vault.close();
    }
  });
  it("receipts file: the document the person sent in THIS turn (by its name, from the work item's list) is filed in one commit; a document that is on the disk but was not sent is not", async () => {
    const vault = await startFakeVault("v-fin");
    const dir = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "turnfiles-"));
    try {
      const sent = nodePath.join(dir, "lunch.jpg");
      await fsp.writeFile(sent, Buffer.from([0xff, 0xd8, 0xff, 1, 2, 3]));
      await fsp.writeFile(nodePath.join(dir, "other.jpg"), Buffer.from([0xff, 0xd8, 0xff, 9]));
      const body = { vendor: "Acme Co", date: "2026-03-05", amount: "12.50", category: "meals", entity: "Acme LLC" };
      const { answers } = await turn(
        [skill("receipts", { brain: "v-fin", entities: "Acme LLC" })],
        vault.url,
        [{ group: "receipts", command: "file", body: { ...body, file: "lunch.jpg" } }, { group: "receipts", command: "file", body: { ...body, file: "other.jpg" } }],
        {},
        { mediaPaths: [sent] },
      );
      expect(answers[0].status).toBe(200);
      expect(answers[0].text).toMatch(/^Filed:/);
      expect(vault.commits).toHaveLength(1);
      expect(answers[1].status).toBe(403); // not sent in this turn
    } finally {
      await vault.close();
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
  it("an agent with no skill that brings a tool has no server address in its command, and the shell is still `tonoman`", async () => {
    const c = await fakeCloud();
    const { reqs } = await turn([], c.api, []);
    expect(reqs[0].cli?.env).toEqual({ TONOMAN_API_URL: c.api, TONOMAN_TOKEN: TOKEN });
  });
  it("when the turn is over the token no longer works on the server", async () => {
    const c = await fakeCloud();
    const { reqs } = await turn([skill("meeting-recap")], c.api, []);
    const e = reqs[0].cli!.env;
    const r = await fetch(`${e.TONOMAN_LOCAL_URL}/tool/plaud/logins`, { method: "POST", headers: { authorization: `Bearer ${e.TONOMAN_TOKEN}` }, body: "{}" }).catch(() => undefined);
    expect(r === undefined || r.status === 401).toBe(true); // the server stops with the runtime, and a token is released when its run ends
  });
});
