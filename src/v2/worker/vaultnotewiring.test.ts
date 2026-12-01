// The vaults block of the context note, through the REAL turn runtime (docs/v2/contract.md, "The context note on a v2 worker"): a turn of a v2 worker asks Cloud for the vaults the speaker may reach (once, with
// that turn's token), puts them in the prompt, and runs no git and no second-brain clone. A fake Cloud stands in for Tonoman Cloud; the harness runner is a spy that keeps the prompt.
import { describe, it, expect, vi, afterEach } from "vitest";

vi.hoisted(() => {
  process.env.TONOMAN_STATE_ROOT = require("node:os").tmpdir() + "/vaultnotewiring-state";
});

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Runner } from "../../harness/claudecode";
import type { TurnEvent, TurnRequest } from "../../core/contracts";
import { createTurnRuntime } from "./runtime";
import { runTurnItem } from "./turns";
import type { RosterRow } from "./rosterrow";
import type { ApiClient, WorkItem } from "./client";
import { mintTurnToken } from "../turntoken";
import * as secondbrain from "../../worker/secondbrain";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 });

const KEY = "0123456789abcdef".repeat(4);
const mint = (user: string) => mintTurnToken(KEY, { pool: "p1", agent: "g-ana", user, turn: "w-" + user, iat: 1_000_000, exp: Math.floor(Date.now() / 1000) + 600 });
// One token for each person, made once: a token made again a second later has another `exp`, and the fake Cloud would not know it (this made the test fail under load, never the product).
const TOKENS = new Map<string, string>();
const tokenOf = (user: string): string => (TOKENS.has(user) || TOKENS.set(user, mint(user)), TOKENS.get(user)!);

const row = (): RosterRow =>
  ({
    id: "g-ana",
    source: "cloud",
    config: {
      guid: "g-ana",
      name: "ana",
      channel: "slack",
      skills: [],
      flows: {},
      connections: [],
      secondbrain: [{ id: "sb1", label: "Brain", repo_url: "https://git.example.test/brain.git", secret_ref: null, subpath: "" }],
      principals: [{ kind: "slack_user_id", value: "UANA", label: "Ana" }, { kind: "slack_user_id", value: "UBOB", label: "Bob" }],
      ...extraConfig,
      botTokenRef: "registry:bot",
      appTokenRef: "registry:app",
    },
    resolved: { botToken: "xoxb-test", appToken: "xapp-test" },
  }) as unknown as RosterRow;

let cloud: Server | undefined;
const loggedLines: string[] = [];
let extraConfig: Record<string, unknown> = {};
afterEach(async () => {
  vi.restoreAllMocks();
  cloud?.closeAllConnections();
  cloud?.close();
  cloud = undefined;
});

/** Runs the turns given ({user}) at the same time, and gives back the prompt each one reached the harness with. Cloud answers by the token's user. */
const accountCalls: { kind: string; user: string }[] = [];
async function turns(users: string[], answerFor: (user: string) => { status: number; body: unknown }, accountsFor: (user: string, kind: string) => { status: number; body: unknown } = () => ({ status: 200, body: { connections: [] } })): Promise<{ prompts: Record<string, string>; calls: { user: string; auth: string }[] }> {
  accountCalls.length = 0;
  const calls: { user: string; auth: string }[] = [];
  cloud = createServer((req, res) => {
    const url = req.url ?? "";
    if (url === "/v1/turn/vaults") {
      const auth = String(req.headers.authorization);
      const user = users.find((u) => auth === `Bearer ${tokenOf(u)}`) ?? "?";
      calls.push({ user, auth });
      const a = answerFor(user);
      res.writeHead(a.status, { "content-type": "application/json" });
      return res.end(JSON.stringify(a.body));
    }
    const m = /^\/v1\/turn\/connections\?kind=(\w+)$/.exec(url);
    if (m) {
      const auth = String(req.headers.authorization);
      const user = users.find((u) => auth === `Bearer ${tokenOf(u)}`) ?? "?";
      accountCalls.push({ kind: m[1]!, user });
      const a = accountsFor(user, m[1]!);
      res.writeHead(a.status, { "content-type": "application/json" });
      return res.end(JSON.stringify(a.body));
    }
    res.writeHead(404);
    res.end("{}");
  });
  await new Promise<void>((r) => cloud!.listen(0, "127.0.0.1", r));
  const cloudUrl = `http://127.0.0.1:${(cloud.address() as AddressInfo).port}`;
  const prompts: Record<string, string> = {};
  vi.spyOn(console, "log").mockImplementation((...a) => void loggedLines.push(a.join(" ")));
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(Runner.prototype, "run").mockImplementation(async function* (req: TurnRequest): AsyncGenerator<TurnEvent> {
    // The speaker is told by the message text, not by the command folder (two turns that install the command at the same time may run without it, under load).
    prompts[req.prompt.includes("hello UANA") ? "UANA" : "UBOB"] = req.prompt;
    yield { kind: "done", final: "ok", usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 } } as TurnEvent;
  });
  const client = { roster: async () => ({ version: 1, agents: [row()] }) } as unknown as ApiClient;
  const stop = new AbortController();
  const rt = await createTurnRuntime(client, stop.signal, () => {}, { inference: "bedrock", servesLogins: true });
  try {
    await Promise.all(
      users.map((u) =>
        runTurnItem(rt, { id: "w-" + u, kind: "turn", attempt: 1, lease_until: "", payload: { agent: "g-ana", conversation: "C-" + u, channel: "slack", user: u, text: "hello " + u, sessionKey: "C#" + u, resume: false, gatewayToken: "gw.tok", turnToken: tokenOf(u), cloudApiUrl: cloudUrl } } as unknown as WorkItem, { signal: new AbortController().signal, postEvents: async () => {} }, { inference: "bedrock", apiUrl: "http://api" }),
      ),
    );
  } finally {
    stop.abort();
  }
  return { prompts, calls };
}

describe("the vaults block in a v2 turn, through the real runtime", () => {
  it("two speakers of one agent, at the same time: each prompt holds the block of its own speaker, each turn asked Cloud once with its own token, and no clone ran", async () => {
    const sync = vi.spyOn(secondbrain, "sync");
    const { prompts, calls } = await turns(["UANA", "UBOB"], (u) => ({ status: 200, body: { vaults: u === "UANA" ? [{ id: "a1", name: "Ana private", mode: "write", state: "active" }] : [{ id: "t1", name: "Team", mode: "read", state: "active" }] } }));
    const why = JSON.stringify({ prompts: Object.keys(prompts), calls, logged: loggedLines.slice(-8) });
    expect(prompts.UANA, why).toMatch(/"Ana private" \(write\)/);
    expect(prompts.UANA).not.toMatch(/Team/);
    expect(prompts.UBOB).toMatch(/"Team" \(read\)/);
    expect(prompts.UBOB).not.toMatch(/Ana private/);
    expect(calls.map((c) => c.user).sort()).toEqual(["UANA", "UBOB"]);
    expect(sync).not.toHaveBeenCalled();
  });
  it("Cloud cannot give the list: the turn runs, with the honest line and no vault named", async () => {
    const { prompts } = await turns(["UANA"], () => ({ status: 500, body: { error: "boom http://10.0.0.9" } }));
    expect(prompts.UANA).toMatch(/could not be read for this turn/);
    expect(prompts.UANA).toMatch(/hello UANA/);
    expect(prompts.UANA).not.toMatch(/10\.0\.0\.9/);
  });
  it("the rest of the note, through the real runtime: two speakers get their own accounts lines, the agent's name and the skills; a kind that fails is said, never 'none connected'", async () => {
    const accounts = (u: string, kind: string) =>
      kind === "plaud" ? { status: 200, body: { connections: [{ kind: "plaud", alias: "u-" + u, label: u === "UANA" ? "Ana's Plaud" : "Ben's Plaud", scope: "mine", status: "connected" }] } }
      : kind === "google" ? { status: 500, body: {} }
      : { status: 200, body: { connections: [] } };
    const { prompts } = await turns(["UANA", "UBOB"], () => ({ status: 200, body: { vaults: [] } }), accounts);
    expect(prompts.UANA).toContain("Ana's Plaud");
    expect(prompts.UANA).not.toContain("Ben's Plaud");
    expect(prompts.UBOB).toContain("Ben's Plaud");
    expect(prompts.UBOB).not.toContain("Ana's Plaud");
    for (const p of [prompts.UANA, prompts.UBOB]) {
      expect(p).toMatch(/Your name is ana/);
      expect(p).toMatch(/accounts of kind google could not be read for this turn/);
      expect(p).not.toMatch(/no outside accounts connected/);
    }
    expect(accountCalls.filter((c) => c.user === "UANA").map((c) => c.kind).sort()).toEqual(["google", "ics", "plaud"]);
    expect(accountCalls.filter((c) => c.user === "UBOB")).toHaveLength(3);
    expect(accountCalls.some((c) => c.user === "?")).toBe(false);
  });
  it("a v2 turn is told what v1's brain turns are told about `tonoman`: the one command, the web (with `tonoman web fetch <address>` when it is granted), and how to read the vaults", async () => {
    extraConfig = { tools: ["web-search", "web-fetch"] };
    try {
      const { prompts } = await turns(["UANA"], () => ({ status: 200, body: { vaults: [] } }));
      expect(prompts.UANA).toMatch(/tonoman web fetch <address>/);
      expect(prompts.UANA).toMatch(/Context vaults hold this person's knowledge/);
    } finally {
      extraConfig = {};
    }
    const { prompts: plain } = await turns(["UANA"], () => ({ status: 200, body: { vaults: [] } }));
    expect(plain.UANA).not.toMatch(/tonoman web fetch/); // not granted: not offered
  });
});
