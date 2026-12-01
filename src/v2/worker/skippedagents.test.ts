// An agent that the worker left out because its secret could not be read ("the bot token ref cannot be read") takes turns as soon as the secret is there, WITHOUT a restart and without a change of the roster
// (found by the Google proof: a mounted secret that shows up after the start). The refresh tick (`refresh()`, each interval) reads the refs of the skipped agents again. Real turn runtime, real files.
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Runner } from "../../harness/claudecode";
import type { TurnEvent, TurnRequest } from "../../core/contracts";
import { createTurnRuntime } from "./runtime";
import { runTurnItem } from "./turns";
import { rosterTag, type RosterRow } from "./rosterrow";
import type { ApiClient, WorkItem } from "./client";
import { mintTurnToken } from "../turntoken";

vi.setConfig({ testTimeout: 30_000 });

let dir: string;
let saved: string | undefined;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "secrets-"));
  saved = process.env.TONOMAN_SECRETS_DIR;
  process.env.TONOMAN_SECRETS_DIR = dir;
  process.env.TONOMAN_STATE_ROOT = path.join(dir, "state");
});
afterEach(async () => {
  vi.restoreAllMocks();
  if (saved === undefined) delete process.env.TONOMAN_SECRETS_DIR;
  else process.env.TONOMAN_SECRETS_DIR = saved;
  await fs.rm(dir, { recursive: true, force: true });
});

const row = (id: string, refs: { bot: string; app: string }): RosterRow =>
  ({ id, source: "cloud", config: { guid: id, name: id, channel: "slack", skills: [], flows: {}, connections: [], secondbrain: [], principals: [{ kind: "slack_user_id", value: "UANA", label: "Ana" }], botTokenRef: refs.bot, appTokenRef: refs.app } }) as unknown as RosterRow;
const writeSecret = async (secret: string, key: string, value: string) => {
  await fs.mkdir(path.join(dir, secret), { recursive: true });
  await fs.writeFile(path.join(dir, secret, key), value);
};

/** A client whose roster answers 304 (null) while the worker holds this version and these values, like runtime-api. */
function client(agents: RosterRow[]) {
  let asks = 0;
  const c = { roster: async (since?: number, tag?: string) => (asks++, since === 1 && tag === rosterTag(agents) ? null : { version: 1, agents }) } as unknown as ApiClient;
  return { c, asks: () => asks };
}
const lines = (log: string[]) => log.filter((l) => /can take turns|skipping/.test(l));

describe("a skipped agent is looked at again on each refresh", () => {
  it("the secret appears after the start: the next refresh (the roster did not change: 304) wires the agent, says so once, and a turn is answered", async () => {
    const log: string[] = [];
    const ana = row("g-ana", { bot: "ana:bot", app: "ana:app" });
    const { c } = client([ana]);
    const stop = new AbortController();
    const rt = await createTurnRuntime(c, stop.signal, (l) => log.push(l), { inference: "bedrock", servesLogins: true });
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    let prompt = "";
    vi.spyOn(Runner.prototype, "run").mockImplementation(async function* (req: TurnRequest): AsyncGenerator<TurnEvent> {
      prompt = req.prompt;
      yield { kind: "done", final: "ok", usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 } } as TurnEvent;
    });
    try {
      await rt.refresh!();
      expect(lines(log).join(" | ")).toMatch(/skipping g-ana .*ref cannot be read/);
      expect(lines(log).join(" | ")).toMatch(/0 agent\(s\) can take turns/);
      // The roster is unchanged and the secret is still missing: another refresh builds nothing and says nothing more.
      const before = log.length;
      await rt.refresh!();
      await rt.refresh!();
      expect(log.slice(before).filter((l) => /skipping|can take turns/.test(l))).toEqual([]);

      await writeSecret("ana", "bot", "xoxb-ana");
      await writeSecret("ana", "app", "xapp-ana");
      await rt.refresh!();
      expect(lines(log).join(" | ")).toMatch(/g-ana can take turns now \(its secret is there\)/);
      expect(lines(log).filter((l) => /1 agent\(s\) can take turns/.test(l))).toHaveLength(1);
      expect(log.filter((l) => /g-ana can take turns now/.test(l))).toHaveLength(1);

      // The agent takes a turn, without a restart.
      const item = { id: "w1", kind: "turn", attempt: 1, lease_until: "", payload: { agent: "g-ana", conversation: "C1", channel: "slack", user: "UANA", text: "hello", sessionKey: "C1#UANA", resume: false, gatewayToken: "gw.tok", turnToken: mintTurnToken("0123456789abcdef".repeat(4), { pool: "p1", agent: "g-ana", user: "UANA", turn: "w1", iat: 1_000_000, exp: Math.floor(Date.now() / 1000) + 600 }), cloudApiUrl: "http://127.0.0.1:1" } } as unknown as WorkItem;
      await runTurnItem(rt, item, { signal: new AbortController().signal, postEvents: async () => {} }, { inference: "bedrock", apiUrl: "http://api" });
      expect(prompt).toContain("hello");
    } finally {
      stop.abort();
    }
  });
  it("only one of the two tokens appears: the agent stays out (it needs both) and nothing is built", async () => {
    const log: string[] = [];
    const { c } = client([row("g-ana", { bot: "ana:bot", app: "ana:app" })]);
    const stop = new AbortController();
    const rt = await createTurnRuntime(c, stop.signal, (l) => log.push(l), { inference: "bedrock", servesLogins: true });
    try {
      await rt.refresh!();
      const before = log.length;
      await writeSecret("ana", "bot", "xoxb-ana");
      await rt.refresh!();
      expect(log.slice(before).filter((l) => /can take turns/.test(l))).toEqual([]);
      await writeSecret("ana", "app", "xapp-ana");
      await rt.refresh!();
      expect(log.filter((l) => /g-ana can take turns now/.test(l))).toHaveLength(1);
    } finally {
      stop.abort();
    }
  });
  it("an agent that was never skipped costs nothing: with every secret there, a refresh on an unchanged roster builds nothing", async () => {
    await writeSecret("ana", "bot", "xoxb-ana");
    await writeSecret("ana", "app", "xapp-ana");
    const log: string[] = [];
    const { c } = client([row("g-ana", { bot: "ana:bot", app: "ana:app" })]);
    const stop = new AbortController();
    const rt = await createTurnRuntime(c, stop.signal, (l) => log.push(l), { inference: "bedrock", servesLogins: true });
    try {
      await rt.refresh!();
      const built = log.filter((l) => /can take turns/.test(l)).length;
      for (let i = 0; i < 3; i++) await rt.refresh!();
      expect(log.filter((l) => /can take turns/.test(l))).toHaveLength(built);
    } finally {
      stop.abort();
    }
  });
});
