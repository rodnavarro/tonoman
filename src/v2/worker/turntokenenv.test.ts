// The worker gives the harness of a turn, and of a skill run, two variables: TONOMAN_API_URL and TONOMAN_TOKEN (docs/v2/contract.md, "The turn token").
// The token is in the environment of that run only: not in a command line, not in a log, a trace or a run event. The turn KEY is never here.
import { describe, it, expect, afterEach, vi } from "vitest";
import { spawn } from "node:child_process";
import { currentHarnessEnv } from "../../harness/turnharnessenv";
import { turnTokenEnv } from "./harnessenv";
import { runTurnItem, type TurnRuntime } from "./turns";
import { runSkillItem, type SkillRuntime } from "./skills";
import type { WorkItem } from "./client";
import type { PostedEvent } from "./events";
import { mintTurnToken } from "../turntoken";

afterEach(() => vi.restoreAllMocks());

const KEY = "0123456789abcdef".repeat(4);
const TOKEN = mintTurnToken(KEY, { pool: "p1", agent: "bot", user: "U1", turn: "w1", iat: 1_000_000, exp: 1_001_500 });
const API = "https://cloud.example.test";

describe("turnTokenEnv", () => {
  it("is the two variables, with the token as it is and the address without a trailing slash", () => {
    expect(turnTokenEnv({ turnToken: TOKEN, cloudApiUrl: API + "/" })).toEqual({ TONOMAN_API_URL: API, TONOMAN_TOKEN: TOKEN });
  });
  it("is empty without a token or without an address, for a token that is not a turn token, and for an address that is not http(s)", () => {
    for (const p of [{}, { turnToken: TOKEN }, { cloudApiUrl: API }, { turnToken: "x.y.z", cloudApiUrl: API }, { turnToken: TOKEN, cloudApiUrl: "file:///etc" }, { turnToken: TOKEN, cloudApiUrl: "javascript:1" }, { turnToken: 5, cloudApiUrl: API }, { turnToken: TOKEN + " x", cloudApiUrl: API }]) {
      expect(turnTokenEnv(p as never), JSON.stringify(p)).toEqual({});
    }
  });
});

const turnItem = (over: Record<string, unknown> = {}) =>
  ({ id: "w1", kind: "turn", attempt: 1, lease_until: "", payload: { agent: "bot", conversation: "C1", channel: "slack", user: "U1", text: "hi", sessionKey: "k", resume: false, gatewayToken: "gw.tok", turnToken: TOKEN, cloudApiUrl: API, turnKey: KEY, ...over } }) as WorkItem;

async function runTurn(how: { inference: "subscription" | "bedrock" | "anthropic"; apiUrl: string } | undefined, item: WorkItem) {
  const seen: { env?: Record<string, string> } = {};
  const events: PostedEvent[] = [];
  const rt: TurnRuntime = {
    admit: async () => ({ admitted: true }),
    runTurn: async () => void (seen.env = currentHarnessEnv()),
    postNotice: async () => {},
  };
  const r = await runTurnItem(rt, item, { signal: new AbortController().signal, postEvents: async (b) => void events.push(...b) }, how);
  return { seen, events, r };
}

describe("a turn", () => {
  it("gets the two variables in its harness environment, whatever the inference", async () => {
    for (const how of [{ inference: "subscription" as const, apiUrl: "http://api" }, { inference: "bedrock" as const, apiUrl: "http://api" }, { inference: "anthropic" as const, apiUrl: "http://api" }]) {
      const { seen, r } = await runTurn(how, turnItem());
      expect(r.state, how.inference).toBe("done");
      expect(seen.env?.TONOMAN_API_URL, how.inference).toBe(API);
      expect(seen.env?.TONOMAN_TOKEN, how.inference).toBe(TOKEN);
    }
  });
  it("keeps the gateway settings next to them, and gives the harness the token but never the key", async () => {
    const { seen } = await runTurn({ inference: "bedrock", apiUrl: "http://api" }, turnItem());
    expect(seen.env?.ANTHROPIC_BEDROCK_BASE_URL).toBe("http://api/v1/llm/bedrock");
    const all = JSON.stringify(seen.env);
    expect(all).not.toContain(KEY);
    expect(Object.keys(seen.env ?? {}).some((k) => /KEY/.test(k) && k !== "ANTHROPIC_API_KEY")).toBe(false);
  });
  it("gets neither variable when the work item has no token", async () => {
    const { seen } = await runTurn({ inference: "subscription", apiUrl: "http://api" }, turnItem({ turnToken: undefined }));
    expect(seen.env?.TONOMAN_TOKEN).toBeUndefined();
    expect(seen.env?.TONOMAN_API_URL).toBeUndefined();
  });
  it("the token is in no event, no log line and no failure text", async () => {
    const logs: string[] = [];
    for (const m of ["log", "error", "warn", "info"] as const) vi.spyOn(console, m).mockImplementation((...a) => void logs.push(a.join(" ")));
    vi.spyOn(process.stderr, "write").mockImplementation((c) => (logs.push(String(c)), true));
    vi.spyOn(process.stdout, "write").mockImplementation((c) => (logs.push(String(c)), true));
    // A turn that fails, with an error that prints its environment (a careless harness): the notice and the result must not carry the token.
    const notices: string[] = [];
    const events: PostedEvent[] = [];
    const rt: TurnRuntime = {
      admit: async () => ({ admitted: true }),
      runTurn: async () => { throw new Error("the harness said: " + JSON.stringify(currentHarnessEnv()).replace(TOKEN, "[its own token]")); },
      postNotice: async (n) => void notices.push((n as { text: string }).text),
    };
    const r = await runTurnItem(rt, turnItem(), { signal: new AbortController().signal, postEvents: async (b) => void events.push(...b) }, { inference: "subscription", apiUrl: "http://api" });
    expect(r.state).toBe("failed");
    const everything = JSON.stringify([r, events, notices]) + logs.join(" ");
    expect(everything).not.toContain(TOKEN);
    expect(everything).not.toContain(KEY);
  });
});

describe("a skill run", () => {
  it("gets the two variables for the body that runs, and nothing when it has no token", async () => {
    const seen: (Record<string, string> | undefined)[] = [];
    const asked: unknown[] = [];
    const act = { skillsDue: async (i: unknown) => (asked.push(i), seen.push(currentHarnessEnv()), { recaps: [], agendas: [], notify: "" }) };
    const rt = { skillActs: async () => act as never, startSkillRun: async () => {} } as SkillRuntime;
    const item = (payload: Record<string, unknown>) => ({ id: "s1", kind: "skill_run", attempt: 1, lease_until: "", payload: { body: "skills-tick", input: { agent: "bot" }, ...payload } }) as WorkItem;
    const ctx = { signal: new AbortController().signal, postEvents: async () => {} };
    expect((await runSkillItem(rt, item({ turnToken: TOKEN, cloudApiUrl: API }), ctx)).state).toBe("done");
    expect((await runSkillItem(rt, item({}), ctx)).state).toBe("done");
    expect(seen[0]).toEqual({ TONOMAN_API_URL: API, TONOMAN_TOKEN: TOKEN });
    expect(seen[1]).toBeUndefined();
    // exactly one question per tick (the tick's own check and the body share one answer), always about the agent of `input`
    expect(asked).toHaveLength(2);
    expect(asked.map((a) => (a as { agent: string }).agent)).toEqual(["bot", "bot"]);
    // an item that names its agent only in the payload is not asked about that agent: the body would not be
    asked.length = 0;
    await runSkillItem(rt, { ...item({ agent: "other" }), payload: { body: "skills-tick", input: {}, agent: "other" } } as WorkItem, ctx);
    expect(asked.map((a) => (a as { agent?: string }).agent)).not.toContain("other");
    expect(asked).toHaveLength(1);
  });
});

describe("the harness process", () => {
  it("has the token in its environment only: never on its command line", async () => {
    // A stand-in for the harness: it prints its own command line and whether the variable is set.
    const out = await new Promise<string>((resolve) => {
      const c = spawn(process.execPath, ["-e", "console.log(JSON.stringify({ argv: process.argv, has: !!process.env.TONOMAN_TOKEN }))"], { env: { ...process.env, ...turnTokenEnv({ turnToken: TOKEN, cloudApiUrl: API }) } });
      let s = "";
      c.stdout.on("data", (d) => (s += d));
      c.on("close", () => resolve(s));
    });
    const j = JSON.parse(out);
    expect(j.has).toBe(true);
    expect(JSON.stringify(j.argv)).not.toContain(TOKEN);
  });
});
