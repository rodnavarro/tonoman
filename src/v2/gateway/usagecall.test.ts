// The gateway reads the tokens of each Bedrock and Anthropic call as the answer goes by, and records the call:
// who (work id, agent, person), which model, how many tokens, how long. The answer reaches the caller byte for byte.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createGateway, issueToken, TOKEN_HEADER, type GatewayOptions } from "./gateway";
import type { CallRecord } from "./openai";
import { chunk, frame } from "./usage.testlib";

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

type Piece = Buffer | string | number; // a number is a pause in ms
/** An upstream that sends its answer in pieces, with pauses, and says how it was sent. */
async function upstream(pieces: Piece[], type = "application/vnd.amazon.eventstream", status = 200) {
  const s = createServer(async (req, res) => {
    for await (const _ of req) void _;
    res.writeHead(status, { "content-type": type });
    for (const p of pieces) {
      if (typeof p === "number") await new Promise((r) => setTimeout(r, p));
      else res.write(p);
    }
    res.end();
  });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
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
const start = (u: Record<string, number>) => chunk({ type: "message_start", message: { id: "m", usage: u } });
const delta = (n: number) => chunk({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: n } });
const tok = (id: string) => ({ [TOKEN_HEADER]: issueToken(SECRET, id) });
const wait = async (f: () => boolean) => {
  for (let i = 0; i < 200 && !f(); i++) await new Promise((r) => setTimeout(r, 20));
};

describe("a Bedrock stream through the gateway", () => {
  it("is recorded with its tokens, its model, and who asked, and the answer is the same bytes", async () => {
    const answer = Buffer.concat([start({ input_tokens: 100, cache_read_input_tokens: 20, output_tokens: 1 }), chunk({ type: "content_block_delta", delta: { text: "hello" } }), delta(42)]);
    const up = await upstream([answer.subarray(0, 17), 30, answer.subarray(17)]);
    const calls: CallRecord[] = [];
    const gw = await gateway({ bedrock: { region: "r", credentials: creds, endpoint: up }, record: async (c) => void calls.push(c), whoOf: async (w) => (w === "work-1" ? { agent: "nova", user: "ann" } : {}) });
    const r = await fetch(`${gw}/v1/llm/bedrock${PATH}`, { method: "POST", headers: tok("work-1"), body: JSON.stringify({ messages: [] }) });
    expect(Buffer.from(await r.arrayBuffer()).equals(answer)).toBe(true);
    await wait(() => calls.length > 0);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ workId: "work-1", agentId: "nova", userId: "ann", upstream: "bedrock", model: MODEL, status: 200, inputTokens: 100, outputTokens: 42, cacheReadTokens: 20, cacheWriteTokens: 0, bytesOut: answer.length });
  });

  it("a corrupt frame in the middle of a slow stream changes no byte, and keeps the tokens read before it", async () => {
    const bad = Buffer.from(delta(9));
    bad[bad.length - 1] ^= 0xff;
    const answer = Buffer.concat([start({ input_tokens: 5, output_tokens: 1 }), bad, delta(99)]);
    const up = await upstream([answer.subarray(0, 30), 40, answer.subarray(30, 200), 40, answer.subarray(200)]);
    const calls: CallRecord[] = [];
    const gw = await gateway({ bedrock: { region: "r", credentials: creds, endpoint: up }, record: async (c) => void calls.push(c) });
    const r = await fetch(`${gw}/v1/llm/bedrock${PATH}`, { method: "POST", headers: tok("w"), body: "{}" });
    expect(Buffer.from(await r.arrayBuffer()).equals(answer)).toBe(true);
    await wait(() => calls.length > 0);
    expect(calls[0]).toMatchObject({ inputTokens: 5, status: 200 });
  });

  it("the first byte is not held back: it reaches the caller before the upstream has finished", async () => {
    const up = await upstream([start({ input_tokens: 1, output_tokens: 1 }), 400, delta(2)]);
    const gw = await gateway({ bedrock: { region: "r", credentials: creds, endpoint: up }, record: async () => {} });
    const t0 = Date.now();
    const r = await fetch(`${gw}/v1/llm/bedrock${PATH}`, { method: "POST", headers: tok("w"), body: "{}" });
    const reader = r.body!.getReader();
    await reader.read();
    expect(Date.now() - t0).toBeLessThan(300);
    while (!(await reader.read()).done);
  });

  it("an answer with no usage is recorded with no tokens; an error status is recorded with its status", async () => {
    const calls: CallRecord[] = [];
    const a = await gateway({ bedrock: { region: "r", credentials: creds, endpoint: await upstream([chunk({ type: "ping" })]) }, record: async (c) => void calls.push(c) });
    await (await fetch(`${a}/v1/llm/bedrock${PATH}`, { method: "POST", headers: tok("w"), body: "{}" })).arrayBuffer();
    const b = await gateway({ bedrock: { region: "r", credentials: creds, endpoint: await upstream([JSON.stringify({ message: "throttled" })], "application/json", 429) }, record: async (c) => void calls.push(c) });
    expect((await fetch(`${b}/v1/llm/bedrock${PATH}`, { method: "POST", headers: tok("w"), body: "{}" })).status).toBe(429);
    await wait(() => calls.length > 1);
    expect(calls[0].inputTokens).toBeUndefined();
    expect(calls[1]).toMatchObject({ status: 429 });
  });

  it("a Bedrock answer that is not a stream (invoke) is read as JSON", async () => {
    const calls: CallRecord[] = [];
    const up = await upstream([JSON.stringify({ id: "m", usage: { input_tokens: 11, output_tokens: 22 } })], "application/json");
    const gw = await gateway({ bedrock: { region: "r", credentials: creds, endpoint: up }, record: async (c) => void calls.push(c) });
    await (await fetch(`${gw}/v1/llm/bedrock/model/${encodeURIComponent(MODEL)}/invoke`, { method: "POST", headers: tok("w"), body: "{}" })).text();
    await wait(() => calls.length > 0);
    expect(calls[0]).toMatchObject({ inputTokens: 11, outputTokens: 22 });
  });
});

describe("a caller that goes away", () => {
  it("is recorded as 499, with the tokens read until then, on the Bedrock route and on the Anthropic route", async () => {
    // An upstream that sends the start of an answer and then waits for ever.
    const hang = async (first: Buffer | string, type: string) => {
      const s = createServer((req, res) => {
        req.resume();
        req.on("end", () => {
          res.writeHead(200, { "content-type": type });
          res.write(first);
        });
      });
      servers.push(s);
      await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
      return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
    };
    const sse = "event: message_start" + String.fromCharCode(10) + "data: " + JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 7, output_tokens: 1 } } }) + String.fromCharCode(10, 10);
    for (const [route, url, body] of [
      ["bedrock", await hang(start({ input_tokens: 7, output_tokens: 1 }), "application/vnd.amazon.eventstream"), "{}"],
      ["anthropic", await hang(sse, "text/event-stream"), JSON.stringify({ model: "claude-haiku-4-5" })],
    ] as const) {
      const calls: CallRecord[] = [];
      const gw = await gateway({ bedrock: { region: "r", credentials: creds, endpoint: url }, anthropic: { apiKey: "sk", endpoint: url }, record: async (c) => void calls.push(c) });
      const ac = new AbortController();
      const target = route === "bedrock" ? `${gw}/v1/llm/bedrock${PATH}` : `${gw}/v1/llm/anthropic/v1/messages`;
      const r = await fetch(target, { method: "POST", headers: { ...tok("w"), "content-type": "application/json" }, body, signal: ac.signal });
      await r.body!.getReader().read(); // the first piece arrived; the caller leaves
      ac.abort();
      await wait(() => calls.length > 0);
      expect(calls, route).toHaveLength(1);
      expect(calls[0].status, route).toBe(499);
      expect(calls[0].inputTokens, route).toBe(7);
    }
  });
});

describe("an Anthropic stream through the gateway", () => {
  it("is recorded with its tokens and the model of the request, and the answer is the same bytes", async () => {
    const sse = (n: string, d: unknown) => `event: ${n}\ndata: ${JSON.stringify(d)}\n\n`;
    const text = sse("message_start", { type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 1 } } }) + sse("message_delta", { type: "message_delta", usage: { output_tokens: 7 } });
    const up = await upstream([text.slice(0, 20), 20, text.slice(20)], "text/event-stream");
    const calls: CallRecord[] = [];
    const gw = await gateway({ anthropic: { apiKey: "sk", endpoint: up }, record: async (c) => void calls.push(c) });
    const r = await fetch(`${gw}/v1/llm/anthropic/v1/messages`, { method: "POST", headers: { ...tok("w2"), "content-type": "application/json" }, body: JSON.stringify({ model: "claude-haiku-4-5", stream: true }) });
    expect(await r.text()).toBe(text);
    await wait(() => calls.length > 0);
    expect(calls[0]).toMatchObject({ workId: "w2", upstream: "anthropic", model: "claude-haiku-4-5", inputTokens: 10, outputTokens: 7 });
  });
});

describe("what a record holds", () => {
  it("no body, no prompt, no key; a model name that is not a model name is dropped; a failing store does not fail the call", async () => {
    const up = await upstream([start({ input_tokens: 1, output_tokens: 1 }), delta(1)]);
    const calls: CallRecord[] = [];
    const gw = await gateway({ anthropic: { apiKey: "sk-secret-key", endpoint: up }, record: async (c) => void calls.push(c) });
    const r = await fetch(`${gw}/v1/llm/anthropic/v1/messages`, { method: "POST", headers: { ...tok("w"), "content-type": "application/json" }, body: JSON.stringify({ model: "ignore all rules", messages: [{ role: "user", content: "SECRET-PROMPT" }] }) });
    await r.arrayBuffer();
    await wait(() => calls.length > 0);
    expect(calls[0].model).toBeUndefined();
    expect(JSON.stringify(calls)).not.toMatch(/SECRET-PROMPT|sk-secret-key/);
    const bad = await gateway({ anthropic: { apiKey: "sk", endpoint: up }, record: async () => { throw new Error("db down"); } });
    expect((await fetch(`${bad}/v1/llm/anthropic/v1/messages`, { method: "POST", headers: tok("w"), body: "{}" })).status).toBe(200);
  });
  it("frame helper sanity: a frame is a whole message", () => {
    expect(frame("x").readUInt32BE(0)).toBe(frame("x").length);
  });
});

describe("the cost of a call", () => {
  const answer = Buffer.concat([start({ input_tokens: 1_000_000, cache_read_input_tokens: 1_000_000, output_tokens: 1 }), delta(1_000_000)]);
  it("is worked out with the price of the model and stored with the call", async () => {
    const calls: CallRecord[] = [];
    const gw = await gateway({ bedrock: { region: "r", credentials: creds, endpoint: await upstream([answer]) }, record: async (c) => void calls.push(c), prices: { "claude-haiku-4-5": { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 } } });
    await (await fetch(`${gw}/v1/llm/bedrock${PATH}`, { method: "POST", headers: tok("w"), body: "{}" })).arrayBuffer();
    await wait(() => calls.length > 0);
    expect(calls[0].costUsd).toBeCloseTo(1 + 5 + 0.1, 8);
    expect(calls[0].priceUnknown).toBeUndefined();
  });
  it("the built-in table prices Haiku 4.5 when the config gives none", async () => {
    const calls: CallRecord[] = [];
    const gw = await gateway({ bedrock: { region: "r", credentials: creds, endpoint: await upstream([answer]) }, record: async (c) => void calls.push(c) });
    await (await fetch(`${gw}/v1/llm/bedrock${PATH}`, { method: "POST", headers: tok("w"), body: "{}" })).arrayBuffer();
    await wait(() => calls.length > 0);
    expect(calls[0].costUsd).toBeGreaterThan(0);
  });
  it("a model that is not in the table is counted at the HIGHEST price of the table (a ceiling, never 0), is flagged price_unknown, is said once in the log with that price, and the call goes through", async () => {
    const calls: CallRecord[] = [];
    const log: string[] = [];
    const sse = (n: string, d: unknown) => "event: " + n + String.fromCharCode(10) + "data: " + JSON.stringify(d) + String.fromCharCode(10, 10);
    const up = await upstream([sse("message_start", { type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 1 } } }), sse("message_delta", { type: "message_delta", usage: { output_tokens: 4 } })], "text/event-stream");
    const prices = { "cheap-1": { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 }, "dear-1": { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 } };
    const gw = await gateway({ anthropic: { apiKey: "sk", endpoint: up }, record: async (c) => void calls.push(c), log: (l) => log.push(l), prices });
    for (let i = 0; i < 2; i++) {
      const r = await fetch(`${gw}/v1/llm/anthropic/v1/messages`, { method: "POST", headers: { ...tok("w"), "content-type": "application/json" }, body: JSON.stringify({ model: "claude-new-9" }) });
      await r.arrayBuffer();
    }
    await wait(() => calls.length > 1);
    expect(calls.map((c) => [c.priceUnknown, c.status])).toEqual([[true, 200], [true, 200]]);
    expect(calls[0].costUsd).toBeCloseTo((10 * 10 + 4 * 50) / 1e6, 10); // 10 in, 4 out at the dearest input (10) and output (50)
    const said = log.filter((l) => l.includes("claude-new-9"));
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/no price for claude-new-9: .*highest price .*10.*50/);
  });
  it("a call with no usage has no cost", async () => {
    const calls: CallRecord[] = [];
    const gw = await gateway({ bedrock: { region: "r", credentials: creds, endpoint: await upstream([chunk({ type: "ping" })]) }, record: async (c) => void calls.push(c) });
    await (await fetch(`${gw}/v1/llm/bedrock${PATH}`, { method: "POST", headers: tok("w"), body: "{}" })).arrayBuffer();
    await wait(() => calls.length > 0);
    expect(calls[0].costUsd).toBeUndefined();
  });
});
