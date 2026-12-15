// The Plaud recap on v2 reads its login from Tonoman Cloud for each work item (docs/v2/contract.md, "Per-person polls"): end to end through the REAL turn runtime and the real poll body, with a fake Cloud
// (the connection routes, answering by the person in the turn token) and the Plaud fake in strict mode (it answers only to an access token that it issued). Nothing is read from a file of the worker.
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";

vi.hoisted(() => {
  process.env.PLAUD_API_BASE = "http://127.0.0.1:8481";
  process.env.TONOMAN_STATE_ROOT = require("node:os").tmpdir() + "/plaudperson-state";
});

import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import * as path from "node:path";
import { createTurnRuntime } from "./runtime";
import { runSkillItem } from "./skills";
import { mintTurnToken } from "../turntoken";
import { claimsOf } from "./toolserver";
import type { RosterRow } from "./rosterrow";
import type { ApiClient, WorkItem } from "./client";

vi.setConfig({ testTimeout: 40_000 });

const PLAUD = "http://127.0.0.1:8481";
const CLIENT = "client_f9e0b214-c11f-434b-8b95-c4497d1feb81";
const REDIRECT = "http://localhost:8199/auth/callback";
const KEY = "0123456789abcdef".repeat(4);
const ACCT1 = "123e4567-e89b-42d3-a456-426614174001";
const ACCT2 = "123e4567-e89b-42d3-a456-426614174002";
let plaud: ChildProcess;
let cloud: Server;
let cloudUrl = "";
let cloudHasShared = true; // false: Cloud has no shared login any more (removed after the worker was wired)
const access: Record<string, string> = {}; // alias -> an access token that the Plaud fake issued
const cloudSeen: { method: string; url: string; user: string }[] = [];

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
  plaud = spawn(process.execPath, [path.join(process.cwd(), "tools", "v2-fakes", "plaud-fake.mjs")], { env: { ...process.env, PORT: "8481", HOST: "127.0.0.1", STRICT_TOKENS: "1" }, stdio: ["ignore", "ignore", "pipe"] });
  await new Promise<void>((ok, no) => {
    plaud.stderr!.on("data", (d) => String(d).includes("listening") && ok());
    setTimeout(() => no(new Error("plaud fake did not start")), 8000);
  });
  access.a1 = await signIn();
  access.s1 = await signIn();
  // Tonoman Cloud, as far as the worker asks: the connections of the person that the turn token names.
  cloud = createServer((req, res) => {
    const token = String(req.headers.authorization ?? "").replace(/^Bearer /, "");
    const user = claimsOf(token)?.user ?? "?";
    cloudSeen.push({ method: req.method ?? "", url: req.url ?? "", user });
    res.writeHead(200, { "content-type": "application/json" });
    if (req.url?.startsWith("/v1/turn/connections?kind=plaud")) {
      const list = user === ACCT1 ? [{ kind: "plaud", alias: "a1", label: "mine", scope: "mine", status: "connected" }] : user === "-" && cloudHasShared ? [{ kind: "plaud", alias: "s1", label: "Team Plaud", scope: "shared", status: "connected" }] : [];
      return res.end(JSON.stringify({ connections: list }));
    }
    const m = /^\/v1\/turn\/connections\/plaud\/([a-z0-9]+)\/access-token$/.exec(req.url ?? "");
    if (m && access[m[1]!]) return res.end(JSON.stringify({ accessToken: access[m[1]!], expiresAt: null }));
    // The vault the recaps are filed in (the poll asks it which recordings are not filed yet): one empty vault the person may write.
    if (req.url === "/v1/turn/vaults") return res.end(JSON.stringify({ vaults: [{ id: "v1", name: "Own", kind: "personal", mode: "write", own: true, state: "active" }] }));
    if (req.url === "/v1/turn/vaults/v1/files") return res.end(JSON.stringify({ revision: "h0", files: [] }));
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise<void>((r) => cloud.listen(0, "127.0.0.1", r));
  cloudUrl = `http://127.0.0.1:${(cloud.address() as AddressInfo).port}`;
});
afterAll(() => {
  plaud.kill();
  cloud.closeAllConnections();
  cloud.close();
});

const voice = (scope: string) => ({ plaud_scope: scope, "transcribe.1.url": "gateway:whisper", "transcribe.1.model": "w", "summarize.1.url": "gateway:chat", "summarize.1.model": "m" });
const row = (id: string, scope: string, connections: unknown[]): RosterRow =>
  ({
    id,
    source: "cloud",
    config: {
      guid: id,
      name: id,
      channel: "slack",
      botTokenRef: "registry:bot",
      appTokenRef: "registry:app",
      flows: { voice: voice(scope) },
      secondbrain: [{ id: "sb1", label: "Brain", repo_url: "https://git.example.test/brain.git", secret_ref: null, subpath: "" }],
      connections,
      principals: [
        { kind: "slack_user_id", value: "U1", label: "Ana", accountId: ACCT1 },
        { kind: "slack_user_id", value: "U2", label: "Ben", accountId: ACCT2 },
      ],
    },
    resolved: { botToken: "xoxb-t", appToken: "xapp-t" },
  }) as unknown as RosterRow;
const conn = (accountId: string | null, scope: string) => ({ kind: "plaud", alias: scope === "shared" ? "s1" : "a1", scope, accountId, status: "connected", connectedAt: "2026-01-01T00:00:00.000Z" });

async function poll(agentRow: RosterRow, payloadExtra: Record<string, unknown>, input: Record<string, unknown>, body = "plaud-poll") {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  const started: { id: string; run: Record<string, unknown> }[] = [];
  const client = {
    roster: async () => ({ version: 1, agents: [agentRow] }),
    startSkillRun: async (id: string, run: Record<string, unknown>) => void started.push({ id, run }),
    skillRecordStatus: async () => undefined,
    openSkillRecord: async () => {},
    closeSkillRecord: async () => {},
  } as unknown as ApiClient;
  const stop = new AbortController();
  const rt = await createTurnRuntime(client, stop.signal);
  try {
    const agent = (agentRow.config as { guid: string }).guid;
    const user = typeof payloadExtra.user === "string" ? payloadExtra.user : "-";
    const iat = Math.floor(Date.now() / 1000);
    const turnToken = mintTurnToken(KEY, { pool: "p", agent, user, turn: "w1", iat, exp: iat + 600 });
    const item = { id: "w1", kind: "skill_run", attempt: 1, lease_until: "", payload: { body, agent, input: { agent, ...input }, turnToken, cloudApiUrl: cloudUrl, ...payloadExtra } } as unknown as WorkItem;
    const result = await runSkillItem(rt, item, { signal: new AbortController().signal, postEvents: async () => {} });
    return { result, started };
  } finally {
    stop.abort();
  }
}

const withCopy = (r: RosterRow): RosterRow => {
  const c = r.config as { skills?: unknown; flows: { voice: Record<string, string> } };
  c.skills = [{ name: "meeting-recap", schedule_enabled: true }];
  c.flows.voice.notify_user = "UOWNER";
  return r;
};

describe("the schedule's `skills-tick` item reads the login too (the recap's schedule row is this body)", () => {
  it("shared: the tick polls the recap copy with the login from Cloud, and starts the run", async () => {
    cloudSeen.length = 0;
    const { result, started } = await poll(withCopy(row("g-tick", "shared", [conn(null, "shared")])), {}, { notify: "UOWNER" }, "skills-tick");
    expect(result).toEqual({ state: "done" });
    expect(started).toHaveLength(1);
    expect(cloudSeen.map((c) => c.method + " " + c.url)).toContain("POST /v1/turn/connections/plaud/s1/access-token");
  });
  it("a tick with no recap copy due, and an agenda-tick, make no Cloud call at all (the login is read only when a copy is due)", async () => {
    cloudSeen.length = 0;
    const agendaOnly = row("g-tick3", "shared", [conn(null, "shared")]);
    (agendaOnly.config as { skills?: unknown }).skills = [{ name: "agenda-brief", schedule_enabled: true, config: { times: "03:00" } }];
    expect((await poll(agendaOnly, {}, { notify: "UOWNER" }, "skills-tick")).result).toEqual({ state: "done" });
    await poll(withCopy(row("g-tick4", "shared", [conn(null, "shared")])), {}, { notify: "UOWNER", version: 1 }, "agenda-tick");
    expect(cloudSeen).toEqual([]);
  });
  it("a login that Cloud no longer has does not fail the tick (the agenda copies run in it): nothing is started", async () => {
    cloudHasShared = false;
    try {
      const { result, started } = await poll(withCopy(row("g-tick2", "shared", [conn(null, "shared")])), {}, { notify: "UOWNER" }, "skills-tick");
      expect(result).toEqual({ state: "done" });
      expect(started).toHaveLength(0);
    } finally {
      cloudHasShared = true;
    }
  });
});

describe("the poll reads its login from Tonoman Cloud", () => {
  it("per person: the poll of one person lists THEIR recordings with the access token that Cloud gave for the turn token of that person, and starts a run for each, as that person, to their chat id", async () => {
    cloudSeen.length = 0;
    const { result, started } = await poll(row("g-per", "per_person", [conn(ACCT1, "per_person")]), { user: ACCT1 }, { person: ACCT1, notify: "U1" });
    expect(result).toEqual({ state: "done" });
    expect(started).toHaveLength(1);
    expect(started[0].run).toMatchObject({ agent: "g-per", user: ACCT1, notify: "U1", title: "Weekly sync (fake)" });
    expect(cloudSeen.every((c) => c.user === ACCT1)).toBe(true); // always asked as that person
    // the login, then the vault that says which recordings are already filed (all as that person)
    expect(cloudSeen.map((c) => c.method + " " + c.url)).toEqual(["GET /v1/turn/connections?kind=plaud", "POST /v1/turn/connections/plaud/a1/access-token", "GET /v1/turn/vaults", "GET /v1/turn/vaults/v1/files"]);
  });
  it("per person: a person whose login Cloud does not have fails the item in plain words, and reads nothing", async () => {
    const { result, started } = await poll(row("g-per2", "per_person", [conn(ACCT2, "per_person")]), { user: ACCT2 }, { person: ACCT2, notify: "U2" });
    expect(result.state).toBe("failed");
    expect(String((result as { error?: string }).error)).toMatch(/not connected/);
    expect(started).toHaveLength(0);
  });
  it("per person: an item whose person is not the person in its own turn token is refused (it could read one person's login and announce it to another)", async () => {
    const { result, started } = await poll(row("g-per3", "per_person", [conn(ACCT1, "per_person"), conn(ACCT2, "per_person")]), { user: ACCT1 }, { person: ACCT2, notify: "U2" });
    expect(result.state).toBe("failed");
    expect(String((result as { error?: string }).error)).toMatch(/not connected/);
    expect(started).toHaveLength(0);
  });
  it("shared: the agent's one login is read from Cloud for the item (user \"-\"), and the poll finds the recordings", async () => {
    cloudSeen.length = 0;
    const { result, started } = await poll(row("g-shared", "shared", [conn(null, "shared")]), {}, { notify: "UOWNER" });
    expect(result).toEqual({ state: "done" });
    expect(started).toHaveLength(1);
    expect(started[0].run).toMatchObject({ agent: "g-shared", notify: "UOWNER" });
    expect(cloudSeen.every((c) => c.user === "-")).toBe(true);
  });
});
