// A turn goes the way its agent's route says (Cloud's inference route, second-brain#613): the gateway family, the model, and the words when a route cannot run.
import { describe, expect, it } from "vitest";
import { runTurnItem, type TurnRuntime } from "./turns";
import type { WorkItem } from "./client";
import { currentHarnessEnv } from "../../harness/turnharnessenv";

function rt() {
  const seen = { env: [] as (Record<string, string> | undefined)[], notices: [] as { text?: string }[], turns: 0 };
  const runtime: TurnRuntime = {
    admit: async () => ({ admitted: true }),
    runTurn: async () => void (seen.turns++, seen.env.push(currentHarnessEnv() ? { ...currentHarnessEnv() } : undefined)),
    postNotice: async (n) => void seen.notices.push(n as { text?: string }),
    refresh: async () => {},
  } as unknown as TurnRuntime;
  return { runtime, seen };
}
const item = (payload: Record<string, unknown>): WorkItem =>
  ({ id: "w1", kind: "turn", attempt: 1, lease_until: "", payload: { agent: "g-a", conversation: "C1", channel: "slack", user: "U1", text: "hi", sessionKey: "k", resume: false, gatewayToken: "gw.token", ...payload } }) as unknown as WorkItem;
const ctx = () => ({ signal: new AbortController().signal, postEvents: async () => {} });

describe("INFERENCE-ROUTE: the harness of a turn follows the agent's route", () => {
  it("an agent on Bedrock goes through the gateway's Bedrock path with the route's model, even when the pool's own inference is a login", async () => {
    const { runtime, seen } = rt();
    await runTurnItem(runtime, item({ route: "bedrock", model: "us.anthropic.claude-sonnet-4-6" }), ctx(), { inference: "subscription", apiUrl: "http://api" });
    expect(seen.env[0]).toMatchObject({ CLAUDE_CODE_USE_BEDROCK: "1", ANTHROPIC_BEDROCK_BASE_URL: "http://api/v1/llm/bedrock", ANTHROPIC_MODEL: "us.anthropic.claude-sonnet-4-6" });
  });
  it("an agent on an API key or an endpoint goes through the gateway's Anthropic path; the key is never in its environment", async () => {
    for (const route of ["anthropic_key", "endpoint"]) {
      const { runtime, seen } = rt();
      await runTurnItem(runtime, item({ route, model: "claude-sonnet-4-6" }), ctx(), { inference: "bedrock", apiUrl: "http://api" });
      expect(seen.env[0], route).toMatchObject({ ANTHROPIC_BASE_URL: "http://api/v1/llm/anthropic", ANTHROPIC_API_KEY: "unused", ANTHROPIC_MODEL: "claude-sonnet-4-6" });
      expect(seen.env[0]?.CLAUDE_CODE_USE_BEDROCK, route).toBeUndefined();
      expect(JSON.stringify(seen.env[0])).not.toMatch(/sk-ant|AKIA/);
    }
  });
  it("an agent on the seat keeps its pool's own inference, as before", async () => {
    const { runtime, seen } = rt();
    await runTurnItem(runtime, item({}), ctx(), { inference: "bedrock", apiUrl: "http://api" });
    expect(seen.env[0]).toMatchObject({ CLAUDE_CODE_USE_BEDROCK: "1" });
    const sub = rt();
    await runTurnItem(sub.runtime, item({ route: "seat" }), ctx(), { inference: "subscription", apiUrl: "http://api" });
    expect(sub.seen.env[0]?.CLAUDE_CODE_USE_BEDROCK).toBeUndefined();
    expect(sub.seen.env[0]?.ANTHROPIC_BASE_URL).toBeUndefined();
  });
  it("a route that cannot run starts no turn and says why in the channel, in one sentence", async () => {
    const { runtime, seen } = rt();
    const r = await runTurnItem(runtime, item({ route: "anthropic_key", routeProblem: "its Anthropic API key is not set" }), ctx(), { inference: "bedrock", apiUrl: "http://api" });
    expect(r.state).toBe("failed");
    expect(seen.turns).toBe(0);
    expect(seen.notices).toHaveLength(1);
    expect(seen.notices[0]!.text).toMatch(/I can't answer yet: its Anthropic API key is not set/);
  });
  it("a route turn with no gateway token fails in words for the operator, not with a silent turn", async () => {
    const { runtime, seen } = rt();
    const r = await runTurnItem(runtime, item({ route: "bedrock", gatewayToken: undefined }), ctx(), { inference: "subscription", apiUrl: "http://api" });
    expect(r.state).toBe("failed");
    expect((r as { error?: string }).error).toMatch(/no gateway token/);
    expect(seen.turns).toBe(0);
  });
});

describe("INFERENCE-ROUTE (C3): a turn that fails on an expired sign-in answers in one plain sentence", () => {
  const expired = () => Object.assign(new Error("Activity task failed"), { cause: new Error("Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again") });
  async function failing(payload: Record<string, unknown>) {
    const { runtime, seen } = rt();
    (runtime as { runTurn: unknown }).runTurn = async () => { throw expired(); };
    const r = await runTurnItem(runtime, item(payload), ctx(), { inference: "subscription", apiUrl: "http://api" });
    return { r, text: seen.notices[0]?.text ?? "" };
  }
  it("no command, no code, and no stack trace; the next step in words", async () => {
    const { r, text } = await failing({});
    expect(r.state).toBe("failed");
    expect(text).toContain("my Claude sign-in has expired or is missing");
    expect(text).not.toMatch(/!connect|`|claude auth login|Failed to authenticate/);
  });
  it("with the address of the Hub's sign-in page in the claim, the reply ends with it", async () => {
    const { text } = await failing({ signInUrl: "https://hub.example/acme/agents/g-a/sign-in" });
    expect(text.endsWith("https://hub.example/acme/agents/g-a/sign-in")).toBe(true);
  });
  it("an address that is not https is never put in a reply", async () => {
    const { text } = await failing({ signInUrl: "javascript:alert(1)" });
    expect(text).toContain("direct message");
    expect(text).not.toContain("javascript");
  });
});
