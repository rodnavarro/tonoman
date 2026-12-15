// The v2 worker serves its own sign-in and usage service (second-brain#628): a seat turn's footer gets its 5h and 7d windows from the login's usage API.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const root = mkdtempSync(path.join(os.tmpdir(), "localruntime-"));
process.env.CLAUDE_CONFIG_ROOT = root; // read when the harness module loads: the logins of this test live in a folder of its own
const TOKEN = "tok-oauth-test-only";
const realFetch = globalThis.fetch;
const seen: { auth?: string; url?: string }[] = [];

beforeAll(async () => {
  const { configHomeFor } = await import("../../harness/claudecode");
  const home = configHomeFor("aria");
  mkdirSync(home, { recursive: true });
  writeFileSync(path.join(home, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: TOKEN } }));
  // A stand-in for Anthropic's usage API: only that address is answered here; the loopback calls are real.
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("https://api.anthropic.com/api/oauth/usage")) {
      seen.push({ url, auth: (init?.headers as Record<string, string> | undefined)?.Authorization });
      return new Response(JSON.stringify({ five_hour: { utilization: 0.01, resets_at: "2026-06-18T04:45:00Z" }, seven_day: { utilization: 16, resets_at: "2026-06-23T21:00:00Z" } }), { status: 200 });
    }
    return realFetch(input, init);
  });
});
afterAll(() => {
  vi.unstubAllGlobals();
  rmSync(root, { recursive: true, force: true });
});

describe("LOCAL-RUNTIME: the v2 worker answers /usage itself", () => {
  it("a seat turn's footer gets the 5h and 7d windows of the agent's own login, read with that login's token", async () => {
    const { startLocalRuntime } = await import("./localruntime");
    const { fetchRemoteAccountUsage, renderStatus } = await import("../../statusline");
    const env: NodeJS.ProcessEnv = {};
    const local = await startLocalRuntime(env);
    try {
      expect(local?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/); // loopback only
      expect(env.AGENT_RUNTIME_URL).toBe(local!.url);
      expect(env.AGENT_RUNTIME_TOKEN).toMatch(/^[0-9a-f]{48}$/);
      const windows = await fetchRemoteAccountUsage(env.AGENT_RUNTIME_URL!, env.AGENT_RUNTIME_TOKEN, "aria");
      expect(windows.map((w) => [w.key, w.usedPct])).toEqual([["5h", 1], ["7d", 16]]);
      expect(seen.at(-1)?.auth).toBe(`Bearer ${TOKEN}`);
      // And the footer a person reads under the answer.
      const now = Date.parse("2026-06-18T00:00:00Z");
      const line = renderStatus("small", { inputTokens: 1, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 1, contextTokens: 68_000, contextWindow: 200_000, iterationsUsed: 3, model: "claude-sonnet-5-5" }, undefined, windows, now);
      expect(line).toBe("c 34% | 5h 1% 4h45m | 7d 16% 5d21h | Sonnet 5.5 · ⟳3");
      // Another agent has no login here: no windows, never this agent's.
      expect(await fetchRemoteAccountUsage(env.AGENT_RUNTIME_URL!, env.AGENT_RUNTIME_TOKEN, "someone-else")).toEqual([]);
      // The token gates it: no token, no windows.
      expect(await fetchRemoteAccountUsage(env.AGENT_RUNTIME_URL!, undefined, "aria")).toEqual([]);
      expect(JSON.stringify(windows)).not.toContain(TOKEN);
    } finally {
      local?.close();
    }
  });

  it("starts nothing when the operator already gave the service's address", async () => {
    const { startLocalRuntime } = await import("./localruntime");
    const env: NodeJS.ProcessEnv = { AGENT_RUNTIME_URL: "http://sidecar:8080" };
    expect(await startLocalRuntime(env)).toBeUndefined();
    expect(env.AGENT_RUNTIME_URL).toBe("http://sidecar:8080");
    expect(env.AGENT_RUNTIME_TOKEN).toBeUndefined();
  });
});
