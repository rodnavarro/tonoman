// The real turn runtime (runtime.ts) gives a turn the `tonoman` command when, and only when, it has a valid turn token (#120). QA removed the `cliRun(...)` line of runtime.ts and
// nothing failed: this test goes through the real `createTurnRuntime`, with the Claude runner's `run` replaced by a recorder, so it runs on every system.
import { describe, it, expect, vi, afterEach } from "vitest";
import { Runner, shellOf } from "../../harness/claudecode";
import type { TurnEvent, TurnRequest } from "../../core/contracts";
import { createTurnRuntime } from "./runtime";
import { runTurnItem } from "./turns";
import type { WorkItem } from "./client";
import { mintTurnToken } from "../turntoken";
import type { RosterRow } from "./rosterrow";
import type { ApiClient } from "./client";

vi.setConfig({ testTimeout: 30_000 });
afterEach(() => vi.restoreAllMocks());

const TOKEN = mintTurnToken("0123456789abcdef".repeat(4), { pool: "p1", agent: "g-ana", user: "UANA", turn: "w1", iat: 1_000_000, exp: 1_001_500 });
const API = "http://api.example.test:8080";
const row = { id: "g-ana", source: "cloud", config: { guid: "g-ana", name: "ana", channel: "slack", principals: [{ kind: "slack_user_id", value: "UANA", label: "Ana" }], botTokenRef: "registry:bot", appTokenRef: "registry:app" }, resolved: { botToken: "xoxb-test", appToken: "xapp-test" } } as unknown as RosterRow;

async function turnRequests(payload: Record<string, unknown>): Promise<TurnRequest[]> {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  const seen: TurnRequest[] = [];
  vi.spyOn(Runner.prototype, "run").mockImplementation(async function* (req: TurnRequest): AsyncGenerator<TurnEvent> {
    seen.push(req);
    yield { kind: "text", text: "hi" } as TurnEvent;
    yield { kind: "done", final: "hi", usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 } } as TurnEvent;
  });
  const client = { roster: async () => ({ version: 1, agents: [row] }) } as unknown as ApiClient;
  const stop = new AbortController();
  const rt = await createTurnRuntime(client, stop.signal, () => {}, { inference: "bedrock", servesLogins: true });
  const item = { id: "w1", kind: "turn", attempt: 1, lease_until: "", payload: { agent: "g-ana", conversation: "C1", channel: "slack", user: "UANA", text: "hello", sessionKey: "c1#UANA", resume: false, gatewayToken: "gw.tok", ...payload } } as unknown as WorkItem;
  let r;
  try {
    r = await runTurnItem(rt, item, { signal: new AbortController().signal, postEvents: async () => {} }, { inference: "bedrock", apiUrl: "http://api" });
  } finally {
    stop.abort();
  }
  if (!seen.length) throw new Error("the runner was not reached: " + JSON.stringify(r));
  return seen;
}

describe("the turn runtime gives a turn the tonoman command from its turn token", () => {
  it("a turn with a turn token runs with a cli (the folder of tonoman, and exactly the two variables), so its shell is `tonoman` alone", async () => {
    const seen = await turnRequests({ turnToken: TOKEN, cloudApiUrl: API });
    expect(seen.length).toBeGreaterThan(0);
    const req = seen[0];
    expect(req.cli?.env).toEqual({ TONOMAN_API_URL: API, TONOMAN_TOKEN: TOKEN });
    expect(req.cli?.binDir).toMatch(/bin$/);
    expect(shellOf(req, true)).toBe("tonoman");
  });
  it("a turn with no turn token, or a token that is not one, has no cli, and its shell stays closed", async () => {
    for (const p of [{}, { turnToken: "not-a-token", cloudApiUrl: API }, { turnToken: TOKEN }, { cloudApiUrl: API }]) {
      const seen = await turnRequests(p);
      expect(seen.length, JSON.stringify(p)).toBeGreaterThan(0);
      expect(seen[0].cli, JSON.stringify(p)).toBeUndefined();
      expect(shellOf(seen[0], true)).toBe("closed");
    }
  });
});
