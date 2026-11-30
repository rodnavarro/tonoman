// A call that is over a budget is refused before it goes upstream, with the error of an Anthropic API, and is recorded.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createGateway, issueToken, TOKEN_HEADER, type GatewayOptions } from "./gateway";
import { makeBudgetGuard, type Budget } from "./budget";
import type { CallRecord } from "./openai";
import { chunk } from "./usage.testlib";

const SECRET = "s";
const servers: Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
});
const creds = async () => ({ accessKeyId: "AKID", secretAccessKey: "sec" });
const MODEL = "us.anthropic.claude-haiku-4-5-20251001-v1:0";
const PATH = `/model/${encodeURIComponent(MODEL)}/invoke-with-response-stream`;
const tok = (id: string) => ({ [TOKEN_HEADER]: issueToken(SECRET, id) });
const wait = async (f: () => boolean) => {
  for (let i = 0; i < 200 && !f(); i++) await new Promise((r) => setTimeout(r, 20));
};

async function upstream() {
  const seen: string[] = [];
  const s = createServer(async (req, res) => {
    for await (const _ of req) void _;
    seen.push(req.url ?? "");
    res.writeHead(200, { "content-type": "application/vnd.amazon.eventstream" });
    res.end(chunk({ type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 1 } } }));
  });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, seen };
}
async function gateway(o: Omit<GatewayOptions, "secret">) {
  const handle = createGateway({ secret: SECRET, ...o });
  const s = createServer(async (req, res) => {
    if (!(await handle(req, res))) (res.writeHead(404), res.end());
  });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}

/** A gateway whose agent `nova` (person `ann`) has spent `usd` today. */
async function setup(budget: Budget | undefined, usd: number, extra: Partial<GatewayOptions> = {}) {
  const up = await upstream();
  const calls: CallRecord[] = [];
  const guard = makeBudgetGuard({ budgetOf: async () => budget, spent: async () => ({ usd, tokens: 0 }), cacheMs: 0 });
  const gw = await gateway({ bedrock: { region: "r", credentials: creds, endpoint: up.url }, record: async (c) => void calls.push(c), whoOf: async () => ({ agent: "nova", user: "ann" }), guard, ...extra });
  return { up, calls, gw };
}
const call = (gw: string, extra: Record<string, string> = {}, body = "{}") => fetch(`${gw}/v1/llm/bedrock${PATH}`, { method: "POST", headers: { ...tok("w"), ...extra }, body });

describe("a call that is over the budget", () => {
  it("is refused before it goes upstream: nothing is spent, and the answer is an Anthropic-shaped error with a message for the person", async () => {
    const { up, gw } = await setup({ unit: "usd", perAgent: { day: 5 } }, 5);
    const r = await call(gw);
    expect(r.status).toBe(402);
    const b = await r.json();
    expect(b).toMatchObject({ type: "error", error: { type: "budget_exceeded", message: "This agent has used its budget for today. It can be used again at 00:00 UTC." } });
    expect(up.seen).toHaveLength(0);
  });
  it("the status is a setting (the test with Claude Code decides the default)", async () => {
    for (const status of [403, 429]) {
      const { gw } = await setup({ unit: "usd", perAgent: { day: 1 } }, 1, { budgetStatus: status });
      expect((await call(gw)).status).toBe(status);
    }
  });
  it("is recorded with its agent, its person and its status, and with no tokens and no cost", async () => {
    const { calls, gw } = await setup({ unit: "usd", perUser: { day: 1 } }, 1);
    await call(gw);
    await wait(() => calls.length > 0);
    expect(calls[0]).toMatchObject({ agentId: "nova", userId: "ann", status: 402, upstream: "bedrock" });
    expect(calls[0].inputTokens).toBeUndefined();
    expect(calls[0].costUsd).toBeUndefined();
  });
});

describe("a call that is under it, or has no budget", () => {
  it("goes upstream and is counted as always", async () => {
    const { up, calls, gw } = await setup({ unit: "usd", perAgent: { day: 5 } }, 4.99);
    expect((await call(gw)).status).toBe(200);
    expect(up.seen).toHaveLength(1);
    await wait(() => calls.length > 0);
    expect(calls[0].status).toBe(200);
  });
  it("no budget in the config means no limit", async () => {
    const { up, gw } = await setup(undefined, 1e9);
    expect((await call(gw)).status).toBe(200);
    expect(up.seen).toHaveLength(1);
  });
  it("a work item that is not for an agent is not limited (there is nothing to count it for)", async () => {
    const up = await upstream();
    const guard = makeBudgetGuard({ budgetOf: async () => ({ unit: "usd", perAgent: { day: 0 } }), spent: async () => ({ usd: 9, tokens: 0 }), cacheMs: 0 });
    const gw = await gateway({ bedrock: { region: "r", credentials: creds, endpoint: up.url }, whoOf: async () => ({}), guard });
    expect((await call(gw)).status).toBe(200);
  });
});

describe("a caller cannot change its budget", () => {
  it("a header or a field of the request that names a limit is not read", async () => {
    const { up, gw } = await setup({ unit: "usd", perAgent: { day: 5 } }, 5);
    const r = await call(gw, { "x-budget-day": "999999", "x-tonoman-budget": "off", "x-tonoman-agent": "other-agent" }, JSON.stringify({ budget: { perAgent: { day: 1e9 } }, agent: "other-agent", user: "bob" }));
    expect(r.status).toBe(402);
    expect(up.seen).toHaveLength(0);
  });
  it("the agent and the person come from the work item (the gateway token), not from the request", async () => {
    const asked: string[] = [];
    const up = await upstream();
    const guard = makeBudgetGuard({ budgetOf: async (a) => (asked.push(a), { unit: "usd", perAgent: { day: 1 } }), spent: async () => ({ usd: 0, tokens: 0 }), cacheMs: 0 });
    const gw = await gateway({ bedrock: { region: "r", credentials: creds, endpoint: up.url }, whoOf: async (w) => ({ agent: `agent-of-${w}` }), guard });
    await call(gw, { "x-agent": "someone-else" });
    expect(asked).toEqual(["agent-of-w"]);
  });
});
