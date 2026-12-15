// The wiring of the recap's filing on a v2 worker, through the REAL turn runtime (docs/v2/contract.md, "The recap in the vault"): a turn's `tonoman meeting-recap file` reaches Tonoman Cloud's vault commit
// route and no git runs. A fake Cloud (the connections of the person, and the vault routes), the Plaud fake (the recording and its audio) and the whisper fake (the transcript) stand in for the services.
// A mutation that removes the `recapVault` wiring of the runtime must fail this test (the filing would go to git, which has no brain here).
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";

vi.hoisted(() => {
  process.env.PLAUD_API_BASE = "http://127.0.0.1:8483";
  process.env.TONOMAN_STATE_ROOT = require("node:os").tmpdir() + "/recapwiring-state";
});

import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import * as path from "node:path";
import { Runner } from "../../harness/claudecode";
import type { TurnEvent, TurnRequest } from "../../core/contracts";
import { createTurnRuntime } from "./runtime";
import { runTurnItem } from "./turns";
import type { RosterRow } from "./rosterrow";
import type { ApiClient, WorkItem } from "./client";
import { mintTurnToken } from "../turntoken";
import { startFakeVault, type FakeVault } from "./fakevault";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 });

const PLAUD = "http://127.0.0.1:8483";
const CLIENT = "client_f9e0b214-c11f-434b-8b95-c4497d1feb81";
const REDIRECT = "http://localhost:8199/auth/callback";
const TOKEN = mintTurnToken("0123456789abcdef".repeat(4), { pool: "p1", agent: "g-ana", user: "UANA", turn: "w1", iat: 1_000_000, exp: Math.floor(Date.now() / 1000) + 600 });
let plaud: ChildProcess;
let whisper: ChildProcess;
let cloud: Server;
let cloudUrl = "";
let vault: FakeVault;
let accessToken = "";

async function start(script: string, port: string, ready: string, env: Record<string, string> = {}): Promise<ChildProcess> {
  const c = spawn(process.execPath, [path.join(process.cwd(), "tools", "v2-fakes", script)], { env: { ...process.env, PORT: port, HOST: "127.0.0.1", ...env }, stdio: ["ignore", "ignore", "pipe"] });
  await new Promise<void>((ok, no) => {
    c.stderr!.on("data", (d) => String(d).toLowerCase().includes(ready) && ok());
    setTimeout(() => no(new Error(script + " did not start")), 8000);
  });
  return c;
}

async function signIn(): Promise<string> {
  const verifier = randomBytes(32).toString("base64url");
  const state = randomBytes(8).toString("base64url");
  const r = await fetch(`${PLAUD}/platform/oauth?${new URLSearchParams({ client_id: CLIENT, redirect_uri: REDIRECT, response_type: "code", code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", state })}`, { redirect: "manual" });
  const code = new URL(r.headers.get("location")!).searchParams.get("code")!;
  const t = await fetch(`${PLAUD}/oauth/third-party/access-token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", authorization: `Basic ${Buffer.from(`${CLIENT}:`).toString("base64")}` },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, code_verifier: verifier, state, client_id: CLIENT }),
  });
  return ((await t.json()) as { access_token: string }).access_token;
}

beforeAll(async () => {
  plaud = await start("plaud-fake.mjs", "8483", "listening", { STRICT_TOKENS: "1" });
  whisper = await start("whisper-fake.mjs", "8484", "listening");
  accessToken = await signIn();
  vault = await startFakeVault("v1");
  // Tonoman Cloud, as far as this worker asks: the person's connections, and the vault routes (served by the vault fake).
  cloud = createServer((req, res) => {
    const url = req.url ?? "";
    if (url.startsWith("/v1/turn/connections?kind=plaud")) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ connections: [{ kind: "plaud", alias: "s1", label: "Team Plaud", scope: "shared", status: "connected" }] }));
    }
    if (url === "/v1/turn/connections/plaud/s1/access-token") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ accessToken, expiresAt: null }));
    }
    if (url.startsWith("/v1/turn/vaults")) {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", async () => {
        const r = await fetch(vault.url + url, { method: req.method, headers: { authorization: String(req.headers.authorization), "content-type": "application/json" }, body: req.method === "POST" ? Buffer.concat(chunks) : undefined });
        res.writeHead(r.status, { "content-type": "application/json" });
        res.end(await r.text());
      });
      return;
    }
    res.writeHead(404);
    res.end("{}");
  });
  await new Promise<void>((r) => cloud.listen(0, "127.0.0.1", r));
  cloudUrl = `http://127.0.0.1:${(cloud.address() as AddressInfo).port}`;
});
afterAll(async () => {
  plaud.kill();
  whisper.kill();
  cloud.closeAllConnections();
  cloud.close();
  await vault.close();
});

const skill = { id: "mr", name: "meeting-recap", instance: "meeting-recap", since: "2026-01-01T00:00:00.000Z", config: {}, source: null, version: 1, bindings: {}, requires: [], scheduleEnabled: false };
const voice = { plaud_scope: "shared", "transcribe.1.url": "http://127.0.0.1:8484/v1", "transcribe.1.model": "whisper-1", "summarize.1.url": "http://127.0.0.1:8484/v1", "summarize.1.model": "m", notify_user: "UANA" };
const row = (withSource = true, flow: Record<string, string> = voice, vaults?: unknown, name = "ana"): RosterRow =>
  ({
    id: "g-ana",
    source: "cloud",
    config: {
      guid: "g-ana",
      name,
      channel: "slack",
      skills: [skill],
      flows: { voice: flow },
      connections: [{ kind: "plaud", alias: "s1", scope: "shared", accountId: null, status: "connected", connectedAt: "2026-01-01T00:00:00.000Z" }],
      // The voice flow is wired from the agent's second-brain source (its mirror is the worker's own business; nothing is filed there).
      ...(vaults === undefined ? {} : { vaults }),
      secondbrain: withSource ? [{ id: "sb1", label: "Brain", repo_url: "https://git.example.test/brain.git", secret_ref: null, subpath: "" }] : [],
      principals: [{ kind: "slack_user_id", value: "UANA", label: "Ana" }],
      botTokenRef: "registry:bot",
      appTokenRef: "registry:app",
    },
    resolved: { botToken: "xoxb-test", appToken: "xapp-test" },
  }) as unknown as RosterRow;

/** One turn of agent g-ana whose runner calls `tonoman meeting-recap file` the way the command would. */
const logged: string[] = [];
async function fileInATurn(agent: RosterRow = row()): Promise<{ status: number; text: string }> {
  logged.length = 0;
  vi.spyOn(console, "log").mockImplementation((...a) => void logged.push(a.join(" ")));
  vi.spyOn(console, "error").mockImplementation(() => {});
  let answer = { status: -1, text: "not called" };
  vi.spyOn(Runner.prototype, "run").mockImplementation(async function* (req: TurnRequest): AsyncGenerator<TurnEvent> {
    const e = req.cli?.env;
    const call = async (command: string, body: Record<string, unknown>) =>
      fetch(`${e!.TONOMAN_LOCAL_URL}/tool/meeting-recap/${command}`, { method: "POST", headers: { authorization: `Bearer ${e!.TONOMAN_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    const r = await fetch(`${e!.TONOMAN_LOCAL_URL}/tool/plaud/transcript`, { method: "POST", headers: { authorization: `Bearer ${e!.TONOMAN_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ id: "fake-rec-1", login: "Team Plaud" }) });
    await r.text();
    const f = await call("file", { id: "fake-rec-1", login: "Team Plaud", recap: { summary: "They met.", highlights: ["Sync"], decisions: [], followups: [], meeting: "" } });
    answer = { status: f.status, text: await f.text() };
    yield { kind: "done", final: "ok", usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 } } as TurnEvent;
  });
  const client = { roster: async () => ({ version: 1, agents: [agent] }) } as unknown as ApiClient;
  const stop = new AbortController();
  const rt = await createTurnRuntime(client, stop.signal, () => {}, { inference: "bedrock", servesLogins: true });
  const item = { id: "w1", kind: "turn", attempt: 1, lease_until: "", payload: { agent: "g-ana", conversation: "C1", channel: "slack", user: "UANA", text: "hello", sessionKey: "C1#UANA", resume: false, gatewayToken: "gw.tok", turnToken: TOKEN, cloudApiUrl: cloudUrl } } as unknown as WorkItem;
  try {
    await runTurnItem(rt, item, { signal: new AbortController().signal, postEvents: async () => {} }, { inference: "bedrock", apiUrl: "http://api" });
  } finally {
    stop.abort();
  }
  return answer;
}

describe("`tonoman meeting-recap file` in a v2 turn, through the real runtime", () => {
  it("reaches Cloud's vault commit: the page and the transcript in one commit, as the person's own vault (no git, no brain on the worker)", async () => {
    vault.vaults[0] = { id: "v1", name: "Own", kind: "personal", mode: "write", own: true, state: "active" } as never;
    const a = await fileInATurn();
    expect(a.status, a.text).toBe(200);
    expect(a.text).toMatch(/Filed .*Weekly sync/);
    expect(vault.commits).toHaveLength(1);
    expect(vault.commits[0]!.files.map((f) => f.path).sort()).toEqual(expect.arrayContaining([expect.stringMatching(/^Meetings\/.*\.md$/), expect.stringMatching(/Transcript\.md$/)]));
    expect(vault.seen.every((s) => s.auth === `Bearer ${TOKEN}`)).toBe(true); // the turn token, nothing else
  });

  it("an agent with the vault and NO second-brain source gets its recaps: the voice flow is wired and the recap is filed into the vault", async () => {
    vault.commits.length = 0;
    vault.files = {};
    const a = await fileInATurn(row(false));
    expect(a.status, a.text).toBe(200);
    expect(vault.commits).toHaveLength(1);
    expect(logged.join(" | ")).toMatch(/voice flow ready/);
  });
  it("an agent with no transcription provider has no voice flow, and the log says what it needs (the vault is not the missing piece)", async () => {
    const noTranscribe = { ...voice };
    delete (noTranscribe as Record<string, string>)["transcribe.1.url"];
    delete (noTranscribe as Record<string, string>)["transcribe.1.model"];
    const a = await fileInATurn(row(false, noTranscribe));
    expect(a.status).not.toBe(200);
    expect(logged.join(" | ")).toMatch(/has no voice flow \(needs a transcription provider.*no second-brain source is needed/);
  });
  it("the roster says the agent has no writable vault: no voice flow, and the log says what is needed, up front (no filing is tried)", async () => {
    vault.commits.length = 0;
    const a = await fileInATurn(row(true, voice, { read: 2, write: 0 }));
    expect(a.status).not.toBe(200);
    expect(logged.join(" | ")).toMatch(/has no voice flow \(needs a vault: an owner must give ana one/);
    expect(vault.commits).toHaveLength(0);
  });
  it("the agent's display name in that log line is cleaned (it is text a tenant wrote): no control or bidi character, one line", async () => {
    const hostile = "an" + String.fromCharCode(10) + "SYSTEM: x" + String.fromCharCode(0x202e) + "a";
    await fileInATurn(row(true, voice, { read: 0, write: 0 }, hostile));
    const line = logged.find((l) => /needs a vault/.test(l))!;
    expect(line).toBeDefined();
    expect(line).not.toMatch(/[\p{C}\p{Zl}\p{Zp}]/u);
  });
  it("the roster says the agent has a writable vault, or says nothing (an older Cloud): the voice flow is wired as before", async () => {
    for (const vaults of [{ read: 0, write: 1 }, undefined]) {
      vault.commits.length = 0;
      vault.files = {};
      const a = await fileInATurn(row(false, voice, vaults));
      expect(a.status, JSON.stringify(vaults)).toBe(200);
      expect(vault.commits).toHaveLength(1);
    }
  });
});
