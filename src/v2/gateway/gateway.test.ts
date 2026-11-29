import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { bedrockModelOf, createGateway, issueToken, TOKEN_HEADER, verifyToken, type GatewayOptions } from "./gateway";

const SECRET = "test-secret";
const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
});

/** A stand-in for Bedrock or Anthropic: it records each request and streams back two chunks. */
async function upstream(): Promise<{ url: string; seen: { path: string; headers: IncomingMessage["headers"]; body: string }[] }> {
  const seen: { path: string; headers: IncomingMessage["headers"]; body: string }[] = [];
  const s = createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    seen.push({ path: req.url ?? "", headers: req.headers, body });
    res.writeHead(200, { "content-type": "application/vnd.amazon.eventstream" });
    res.write("chunk-1;");
    setTimeout(() => res.end("chunk-2"), 20);
  });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, seen };
}

async function gateway(o: Omit<GatewayOptions, "secret">): Promise<string> {
  const handle = createGateway({ secret: SECRET, ...o });
  const s = createServer(async (req, res) => {
    if (!(await handle(req, res))) {
      res.writeHead(404);
      res.end();
    }
  });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}

const creds = async () => ({ accessKeyId: "AKIDEXAMPLE", secretAccessKey: "secret", sessionToken: "session" });
const MODEL = "us.anthropic.claude-haiku-4-5-20251001-v1:0";
const PATH = `/model/${encodeURIComponent(MODEL)}/invoke-with-response-stream`;

describe("gateway token", () => {
  it("names the work item it was issued for", () => {
    expect(verifyToken(SECRET, issueToken(SECRET, "work-1"))).toBe("work-1");
  });
  it("is refused when changed, missing or signed with another secret", () => {
    const t = issueToken(SECRET, "work-1");
    expect(verifyToken(SECRET, t.replace("work-1", "work-2"))).toBeNull();
    expect(verifyToken(SECRET, undefined)).toBeNull();
    expect(verifyToken("other", t)).toBeNull();
  });
});

describe("bedrockModelOf", () => {
  it("reads the model id from a runtime path", () => {
    expect(bedrockModelOf(PATH)).toEqual({ model: MODEL, path: PATH });
    // Claude Code sends the id unencoded; the gateway forwards the encoded form that it signs.
    expect(bedrockModelOf(`/model/${MODEL}/invoke`)).toEqual({ model: MODEL, path: `/model/${encodeURIComponent(MODEL)}/invoke` });
    expect(bedrockModelOf("/model/x/delete")).toBeNull();
  });
});

describe("Bedrock through the gateway", () => {
  it("signs the request with the runtime's credentials and streams the answer back", async () => {
    const up = await upstream();
    const gw = await gateway({ bedrock: { region: "us-east-2", credentials: creds, endpoint: up.url } });
    const r = await fetch(`${gw}/v1/llm/bedrock${PATH}`, {
      method: "POST",
      headers: { [TOKEN_HEADER]: issueToken(SECRET, "work-1"), "content-type": "application/json" },
      body: JSON.stringify({ messages: [] }),
    });
    expect(r.status).toBe(200);
    expect(await r.text()).toBe("chunk-1;chunk-2");
    expect(up.seen).toHaveLength(1);
    const sent = up.seen[0];
    expect(sent.path).toBe(PATH);
    expect(sent.body).toBe(JSON.stringify({ messages: [] }));
    expect(sent.headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/us-east-2\/bedrock\/aws4_request/);
    expect(sent.headers["x-amz-security-token"]).toBe("session");
    // The harness's gateway token never leaves the runtime.
    expect(sent.headers[TOKEN_HEADER]).toBeUndefined();
  });

  it("refuses a call with no valid gateway token, and forwards nothing", async () => {
    const up = await upstream();
    const gw = await gateway({ bedrock: { region: "us-east-2", credentials: creds, endpoint: up.url } });
    const r = await fetch(`${gw}/v1/llm/bedrock${PATH}`, { method: "POST", body: "{}" });
    expect(r.status).toBe(401);
    expect(up.seen).toHaveLength(0);
  });

  it("refuses a model that is not allowed", async () => {
    const up = await upstream();
    const gw = await gateway({ bedrock: { region: "us-east-2", credentials: creds, endpoint: up.url, allowModels: ["another-model"] } });
    const r = await fetch(`${gw}/v1/llm/bedrock${PATH}`, { method: "POST", headers: { [TOKEN_HEADER]: issueToken(SECRET, "w") }, body: "{}" });
    expect(r.status).toBe(403);
    expect(up.seen).toHaveLength(0);
  });
});

describe("Anthropic API through the gateway", () => {
  it("adds the runtime's API key and keeps the harness's version headers", async () => {
    const up = await upstream();
    const gw = await gateway({ anthropic: { apiKey: "sk-real", endpoint: up.url } });
    const r = await fetch(`${gw}/v1/llm/anthropic/v1/messages?beta=true`, {
      method: "POST",
      headers: { [TOKEN_HEADER]: issueToken(SECRET, "work-2"), "anthropic-version": "2023-06-01", "x-api-key": "sk-fake-from-harness" },
      body: "{}",
    });
    expect(r.status).toBe(200);
    const sent = up.seen[0];
    expect(sent.path).toBe("/v1/messages?beta=true");
    expect(sent.headers["x-api-key"]).toBe("sk-real");
    expect(sent.headers["anthropic-version"]).toBe("2023-06-01");
    expect(sent.headers[TOKEN_HEADER]).toBeUndefined();
  });
});

it("leaves other paths to the rest of the API", async () => {
  const gw = await gateway({});
  expect((await fetch(`${gw}/v1/jobs`, { method: "POST" })).status).toBe(404);
});
