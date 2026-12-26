// A worker that is new to an agent answers its first turn on the login that Cloud holds (Cloud #573). The login file is restored BEFORE
// the worker asks who is signed in, and a sign-in is never started for a login that is there. Real turn runtime and real files; Claude Code's
// own status answer is replaced by "the login file is there".
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const root = vi.hoisted(() => {
  const r = `${process.env.TEMP ?? process.env.TMPDIR ?? "/tmp"}/loginrestore-${process.pid}`;
  process.env.CLAUDE_CONFIG_ROOT = r;
  return r;
});
vi.mock("./loginstatus", async () => ({
  ...(await vi.importActual<typeof import("./loginstatus")>("./loginstatus")),
  signedInAgents: async (ids: string[], dirOf: (id: string) => string) => {
    const out = new Set<string>();
    for (const id of ids) if (await fs.access(path.join(dirOf(id), ".credentials.json")).then(() => true, () => false)) out.add(id);
    return out;
  },
}));
const signIns = vi.hoisted(() => ({ n: 0 }));
vi.mock("../../worker/authgate", async () => ({
  ...(await vi.importActual<typeof import("../../worker/authgate")>("../../worker/authgate")),
  startSignIn: async () => {
    signIns.n++;
    return { ok: false, reason: "test: a sign-in was started" };
  },
}));
import { createTurnRuntime } from "./runtime";
import { configHomeFor } from "../../harness/claudecode";
import { rosterTag, type RosterRow } from "./rosterrow";
import type { ApiClient } from "./client";

const LOGIN = (expiresAt: number) => JSON.stringify({ claudeAiOauth: { accessToken: "a", refreshToken: "r", expiresAt } });
let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "secrets-"));
  process.env.TONOMAN_SECRETS_DIR = dir;
  process.env.TONOMAN_STATE_ROOT = path.join(dir, "state");
  signIns.n = 0;
  await fs.rm(root, { recursive: true, force: true });
  await fs.mkdir(path.join(dir, "ana"), { recursive: true });
  await fs.writeFile(path.join(dir, "ana", "bot"), "xoxb-ana");
  await fs.writeFile(path.join(dir, "ana", "app"), "xapp-ana");
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(dir, { recursive: true, force: true });
  await fs.rm(root, { recursive: true, force: true });
});

const seat = { id: "g-ana", source: "cloud", config: { guid: "g-ana", name: "g-ana", channel: "slack", skills: [], flows: {}, connections: [], secondbrain: [], inferenceRoute: "seat", principals: [{ kind: "slack_user_id", value: "UANA", label: "Ana" }], botTokenRef: "ana:bot", appTokenRef: "ana:app" } } as unknown as RosterRow;
/** Cloud as the worker sees it: the roster, and the sealed logins (a map). */
const client = (logins: Record<string, string>) =>
  ({ roster: async () => ({ version: 1, agents: [seat], tag: rosterTag([seat]) }), getLogin: async (a: string) => logins[a] ?? null, putLogin: async (a: string, _p: unknown, v: string) => ((logins[a] = v), true) }) as unknown as ApiClient;
const env = { channel: "slack", conversation: "C1", user: "UANA", text: "hello" } as never;

describe("the first turn of a fresh worker (Cloud #573)", () => {
  it("Cloud holds the login, the worker has no file: the first message passes the gate and no sign-in starts", async () => {
    const log: string[] = [];
    const stop = new AbortController();
    const rt = await createTurnRuntime(client({ "g-ana": LOGIN(Date.now() + 3_600_000) }), stop.signal, (l) => log.push(l), { inference: "seat" });
    try {
      await rt.refresh!();
      expect(log.join("\n")).toContain("login: g-ana is signed in on this worker");
      expect(await rt.admit!("g-ana", env)).toEqual({ admitted: true });
      expect(signIns.n).toBe(0);
    } finally {
      stop.abort();
    }
  });

  it("a login that arrives after the build (a restore the gate triggers) is looked at again before a sign-in is offered", async () => {
    const log: string[] = [];
    const logins: Record<string, string> = {};
    const stop = new AbortController();
    const rt = await createTurnRuntime(client(logins), stop.signal, (l) => log.push(l), { inference: "seat" });
    try {
      await rt.refresh!();
      expect(log.join("\n")).toContain("login: g-ana is not signed in on this worker");
      logins["g-ana"] = LOGIN(Date.now() + 3_600_000); // another worker of the pool signed in meanwhile
      expect(await rt.admit!("g-ana", env)).toEqual({ admitted: true });
      expect(signIns.n).toBe(0);
    } finally {
      stop.abort();
    }
  });

  it("no login anywhere: the gate still asks for a sign-in", async () => {
    const stop = new AbortController();
    const rt = await createTurnRuntime(client({}), stop.signal, () => {}, { inference: "seat" });
    try {
      await rt.refresh!();
      const a = await rt.admit!("g-ana", env);
      expect(a).toMatchObject({ admitted: false, why: "login" });
    } finally {
      stop.abort();
    }
  });
});

void configHomeFor;
