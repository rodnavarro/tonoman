// The gateway route to OpenAI-compatible model servers (whisper, Ollama): POST /v1/llm/openai/<name>/<path>.
// The upstreams are config, never from the request. A caller is a work item (its gateway token) or a named key with a scope.
import { createServer, type IncomingMessage, type Server } from "node:http";
import * as net from "node:net";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createGateway, issueToken, TOKEN_HEADER } from "./gateway";
import { parseKeys, parseUpstreams, routeOf, type CallRecord, type OpenAiOptions } from "./openai";

const SECRET = "test-secret";
const servers: Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
});

type Seen = { method: string; path: string; headers: IncomingMessage["headers"]; body: Buffer };
/** A stand-in for a whisper or Ollama server. It records each request, and answers as `reply` says. */
async function upstream(reply: (req: Seen) => { status?: number; type?: string; body: string | Buffer } = () => ({ body: "{}" })) {
  const seen: Seen[] = [];
  const s = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const r: Seen = { method: req.method ?? "", path: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks) };
    seen.push(r);
    const a = reply(r);
    res.writeHead(a.status ?? 200, { "content-type": a.type ?? "application/json" });
    res.end(a.body);
  });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, seen };
}

async function gateway(openai: OpenAiOptions) {
  const handle = createGateway({ secret: SECRET, openai });
  const s = createServer(async (req, res) => {
    if (!(await handle(req, res))) (res.writeHead(404), res.end());
  });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}

const tok = (id = "work-1") => ({ [TOKEN_HEADER]: issueToken(SECRET, id) });
const json = { "content-type": "application/json" };

describe("routeOf: the path is checked after decoding and normalising", () => {
  it("accepts the allowed paths of a named upstream", () => {
    expect(routeOf("/v1/llm/openai/whisper/audio/transcriptions")).toEqual({ name: "whisper", path: "/audio/transcriptions" });
    expect(routeOf("/v1/llm/openai/gemma/chat/completions")).toEqual({ name: "gemma", path: "/chat/completions" });
    expect(routeOf("/v1/llm/openai/gemma/embeddings")).toEqual({ name: "gemma", path: "/embeddings" });
    expect(routeOf("/v1/llm/openai/gemma/models")).toEqual({ name: "gemma", path: "/models" });
  });
  it("refuses a path that is not on the list, and every dot, slash and encoding trick", () => {
    const bad = [
      "/v1/llm/openai/gemma/api/pull",
      "/v1/llm/openai/gemma/chat/completions/extra",
      "/v1/llm/openai/gemma/../whisper/models",
      "/v1/llm/openai/gemma/%2e%2e/models",
      "/v1/llm/openai/gemma/chat/%2e%2e/chat/completions",
      "/v1/llm/openai/gemma//chat/completions",
      "/v1/llm/openai/gemma/chat%2Fcompletions",
      "/v1/llm/openai/gemma/chat%5Ccompletions",
      "/v1/llm/openai/gemma/chat/completions%00",
      "/v1/llm/openai/gemma/chat/completions/",
      "/v1/llm/openai/gemma/./models",
      "/v1/llm/openai/../x/models",
      "/v1/llm/openai//models",
      "/v1/llm/openai/gemma",
      "/v1/llm/openai/",
      "/v1/llm/openai/ge%mma/models",
    ];
    for (const p of bad) expect(routeOf(p), p).toBeNull();
  });
});

describe("config", () => {
  it("an upstream URL must be http or https, and have a host", () => {
    expect(parseUpstreams('{"a":{"url":"http://h:1/v1"}}').a.url).toBe("http://h:1/v1");
    for (const u of ["file:///etc/passwd", "ftp://h/v1", "javascript:1", "h:1/v1", "//h/v1", "http://", ""]) expect(() => parseUpstreams(JSON.stringify({ a: { url: u } })), u).toThrow();
    expect(() => parseUpstreams("not json")).toThrow();
  });
  it("a key has a name, a secret value and a scope of upstream names", () => {
    expect(parseKeys('{"reindex":{"key":"k1","allow":["gemma"]}}').reindex.allow).toEqual(["gemma"]);
    expect(() => parseKeys('{"x":{"key":"","allow":["a"]}}')).toThrow();
    expect(() => parseKeys('{"x":{"key":"k","allow":[]}}')).toThrow();
  });
});

describe("a work item calls an upstream through the gateway", () => {
  it("forwards a chat call: the upstream's own key is added, the caller's token is not sent on, and the answer comes back", async () => {
    const up = await upstream(() => ({ body: JSON.stringify({ choices: [{ message: { content: "hi" } }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }) }));
    const calls: CallRecord[] = [];
    const gw = await gateway({ upstreams: { gemma: { url: up.url + "/v1", key: "UPSTREAM-KEY" } }, record: async (c) => void calls.push(c) });
    const r = await fetch(`${gw}/v1/llm/openai/gemma/chat/completions`, { method: "POST", headers: { ...json, ...tok(), authorization: "Bearer caller-secret" }, body: JSON.stringify({ model: "gemma", messages: [] }) });
    expect(r.status).toBe(200);
    expect((await r.json()).choices[0].message.content).toBe("hi");
    expect(up.seen[0].path).toBe("/v1/chat/completions");
    expect(up.seen[0].headers.authorization).toBe("Bearer UPSTREAM-KEY");
    expect(up.seen[0].headers[TOKEN_HEADER]).toBeUndefined();
    expect(JSON.stringify(up.seen[0].headers)).not.toContain("caller-secret");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ workId: "work-1", upstream: "gemma", model: "gemma", path: "/chat/completions", status: 200, usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } });
  });

  it("maps a friendly model name to the server's name in a JSON body", async () => {
    const up = await upstream();
    const gw = await gateway({ upstreams: { gemma: { url: up.url + "/v1", models: { gemma: "gemma4:latest" } } } });
    await fetch(`${gw}/v1/llm/openai/gemma/chat/completions`, { method: "POST", headers: { ...json, ...tok() }, body: JSON.stringify({ model: "gemma", messages: [{ role: "user", content: "x" }] }) });
    expect(JSON.parse(up.seen[0].body.toString())).toMatchObject({ model: "gemma4:latest", messages: [{ role: "user", content: "x" }] });
  });

  it("streams a large upload (more than the buffered limit of the other routes) to the upstream, byte for byte", async () => {
    const up = await upstream(() => ({ body: JSON.stringify({ text: "ok", duration: 12.5 }) }));
    const calls: CallRecord[] = [];
    const gw = await gateway({ upstreams: { whisper: { url: up.url + "/v1" } }, record: async (c) => void calls.push(c) });
    const audio = Buffer.alloc(25 * 1024 * 1024, 7);
    const r = await fetch(`${gw}/v1/llm/openai/whisper/audio/transcriptions`, { method: "POST", headers: { "content-type": "multipart/form-data; boundary=zz", ...tok() }, body: audio });
    expect(r.status).toBe(200);
    expect(up.seen[0].body.length).toBe(audio.length);
    expect(up.seen[0].headers["content-type"]).toBe("multipart/form-data; boundary=zz");
    expect(calls[0]).toMatchObject({ upstream: "whisper", path: "/audio/transcriptions", bytesIn: audio.length, usage: { duration: 12.5 } });
  });

  it("a body over the route's limit is refused with 413", async () => {
    const up = await upstream();
    const gw = await gateway({ upstreams: { whisper: { url: up.url } }, maxBody: 1000 });
    const r = await fetch(`${gw}/v1/llm/openai/whisper/audio/transcriptions`, { method: "POST", headers: { "content-type": "application/octet-stream", ...tok() }, body: Buffer.alloc(5000) });
    expect(r.status).toBe(413);
  });

  it("an answer that is a stream (not JSON) is passed on as it is", async () => {
    const up = await upstream(() => ({ type: "text/event-stream", body: "data: a\n\ndata: [DONE]\n\n" }));
    const gw = await gateway({ upstreams: { gemma: { url: up.url } } });
    const r = await fetch(`${gw}/v1/llm/openai/gemma/chat/completions`, { method: "POST", headers: { ...json, ...tok() }, body: JSON.stringify({ stream: true }) });
    expect(await r.text()).toBe("data: a\n\ndata: [DONE]\n\n");
  });

  it("an error of the upstream goes back with its status, and is counted", async () => {
    const up = await upstream(() => ({ status: 500, body: JSON.stringify({ error: "boom" }) }));
    const calls: CallRecord[] = [];
    const gw = await gateway({ upstreams: { gemma: { url: up.url } }, record: async (c) => void calls.push(c) });
    const r = await fetch(`${gw}/v1/llm/openai/gemma/chat/completions`, { method: "POST", headers: { ...json, ...tok() }, body: "{}" });
    expect(r.status).toBe(500);
    expect(calls[0].status).toBe(500);
  });

  it("an upstream that is not reachable gives 502, and a slow one gives 504", async () => {
    const dead = await upstream();
    const deadUrl = dead.url;
    const closed = servers.pop()!;
    closed.closeAllConnections();
    await new Promise((r) => closed.close(r)); // nothing listens on that port any more
    const slow = await upstream(() => ({ body: "{}" }));
    const slowServer = servers[servers.length - 1];
    slowServer.removeAllListeners("request");
    slowServer.on("request", () => {}); // never answers
    const gw = await gateway({ upstreams: { dead: { url: deadUrl }, slow: { url: slow.url } }, timeoutMs: 200 });
    expect((await fetch(`${gw}/v1/llm/openai/dead/models`, { headers: tok() })).status).toBe(502);
    expect((await fetch(`${gw}/v1/llm/openai/slow/models`, { headers: tok() })).status).toBe(504);
  });

  it("a GET of /models is forwarded, and a GET of a POST path is refused", async () => {
    const up = await upstream(() => ({ body: JSON.stringify({ data: [] }) }));
    const gw = await gateway({ upstreams: { gemma: { url: up.url + "/v1" } } });
    expect((await fetch(`${gw}/v1/llm/openai/gemma/models`, { headers: tok() })).status).toBe(200);
    expect(up.seen[0]).toMatchObject({ method: "GET", path: "/v1/models" });
    expect((await fetch(`${gw}/v1/llm/openai/gemma/chat/completions`, { headers: tok() })).status).toBe(405);
  });
});

describe("who may call, and what", () => {
  it("no credential, a wrong token, or an unknown upstream name gets 401 or 404, and nothing reaches the upstream", async () => {
    const up = await upstream();
    const gw = await gateway({ upstreams: { gemma: { url: up.url } }, keys: { reindex: { key: "k-reindex", allow: ["gemma"] } } });
    const url = `${gw}/v1/llm/openai/gemma/models`;
    expect((await fetch(url)).status).toBe(401);
    expect((await fetch(url, { headers: { [TOKEN_HEADER]: "work-1.bad" } })).status).toBe(401);
    expect((await fetch(url, { headers: { authorization: "Bearer wrong" } })).status).toBe(401);
    expect((await fetch(`${gw}/v1/llm/openai/nope/models`, { headers: tok() })).status).toBe(404);
    expect(up.seen).toHaveLength(0);
  });

  it("a named key works for the upstreams of its scope only, and the call is counted under the key's name", async () => {
    const a = await upstream();
    const b = await upstream();
    const calls: CallRecord[] = [];
    const gw = await gateway({ upstreams: { gemma: { url: a.url }, whisper: { url: b.url } }, keys: { reindex: { key: "k-reindex", allow: ["gemma"] } }, record: async (c) => void calls.push(c) });
    const h = { authorization: "Bearer k-reindex" };
    expect((await fetch(`${gw}/v1/llm/openai/gemma/models`, { headers: h })).status).toBe(200);
    expect((await fetch(`${gw}/v1/llm/openai/whisper/models`, { headers: h })).status).toBe(403);
    expect(b.seen).toHaveLength(0);
    expect(calls.map((c) => [c.keyName, c.workId, c.upstream, c.status])).toEqual([["reindex", undefined, "gemma", 200]]);
    expect(a.seen[0].headers.authorization).toBeUndefined(); // the caller's key is not sent on, and this upstream has none
  });

  it("a key of the same length that differs is refused (the compare does not stop at the first byte)", async () => {
    const up = await upstream();
    const gw = await gateway({ upstreams: { gemma: { url: up.url } }, keys: { reindex: { key: "k-reindex", allow: ["gemma"] } } });
    expect((await fetch(`${gw}/v1/llm/openai/gemma/models`, { headers: { authorization: "Bearer k-reindeX" } })).status).toBe(401);
  });

  it("a request path that is off the list gets 404, and nothing reaches the upstream", async () => {
    const up = await upstream();
    const gw = await gateway({ upstreams: { gemma: { url: up.url } } });
    const r = await fetch(`${gw}/v1/llm/openai/gemma/api/pull`, { method: "POST", headers: { ...json, ...tok() }, body: "{}" });
    expect(r.status).toBe(404);
    expect(up.seen).toHaveLength(0);
  });

  it("with no openai upstreams configured, the route is not there", async () => {
    const handle = createGateway({ secret: SECRET });
    const s = createServer(async (req, res) => ((await handle(req, res)) ? undefined : (res.writeHead(404), res.end())));
    servers.push(s);
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
    const r = await fetch(`http://127.0.0.1:${(s.address() as AddressInfo).port}/v1/llm/openai/gemma/models`, { headers: tok() });
    expect(r.status).toBe(404);
  });
});

describe("what is recorded and what is not", () => {
  it("a call record has the shape and no body, no prompt, no key", async () => {
    const up = await upstream(() => ({ body: JSON.stringify({ choices: [{ message: { content: "SECRET-ANSWER" } }] }) }));
    const calls: CallRecord[] = [];
    const gw = await gateway({ upstreams: { gemma: { url: up.url, key: "UPSTREAM-KEY" } }, keys: { k: { key: "CALLER-KEY", allow: ["gemma"] } }, record: async (c) => void calls.push(c) });
    await fetch(`${gw}/v1/llm/openai/gemma/chat/completions`, { method: "POST", headers: { ...json, authorization: "Bearer CALLER-KEY" }, body: JSON.stringify({ model: "gemma", messages: [{ role: "user", content: "SECRET-PROMPT" }] }) });
    const text = JSON.stringify(calls);
    expect(text).not.toMatch(/SECRET-PROMPT|SECRET-ANSWER|UPSTREAM-KEY|CALLER-KEY/);
    expect(Object.keys(calls[0]).sort()).toEqual(["at", "bytesIn", "bytesOut", "keyName", "ms", "model", "path", "status", "upstream", "usage", "workId"].filter((k) => k in calls[0]).sort());
    expect(calls[0].bytesOut).toBeGreaterThan(0);
    expect(calls[0].ms).toBeGreaterThanOrEqual(0);
  });

  it("a record that fails to be stored does not fail the call", async () => {
    const up = await upstream();
    const gw = await gateway({ upstreams: { gemma: { url: up.url } }, record: async () => { throw new Error("db down"); } });
    expect((await fetch(`${gw}/v1/llm/openai/gemma/models`, { headers: tok() })).status).toBe(200);
  });
});

/** A stand-in for the tailnet egress: an HTTP proxy that takes CONNECT, and records where each tunnel went. */
async function fakeProxy() {
  const tunnels: string[] = [];
  const s = createServer((_req, res) => (res.writeHead(405), res.end())); // a plain forward is not what the gateway sends
  s.on("connect", (req, client, head) => {
    tunnels.push(req.url ?? "");
    const [host, port] = (req.url ?? "").split(":");
    const up = net.connect(Number(port), host, () => {
      client.write("HTTP/1.1 200 Connection Established" + String.fromCharCode(13, 10, 13, 10));
      if (head.length) up.write(head);
      up.pipe(client);
      client.pipe(up);
    });
    up.on("error", () => client.destroy());
    client.on("error", () => up.destroy());
  });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, tunnels };
}

describe("an upstream with a proxy", () => {
  it("its requests go through the proxy (a JSON call and a streamed upload), and an upstream with no proxy goes direct", async () => {
    const viaProxy = await upstream(() => ({ body: JSON.stringify({ text: "ok" }) }));
    const direct = await upstream();
    const proxy = await fakeProxy();
    const gw = await gateway({ upstreams: { whisper: { url: viaProxy.url + "/v1", proxy: proxy.url }, gemma: { url: direct.url + "/v1" } } });
    const hostport = viaProxy.url.replace("http://", "");
    expect((await fetch(`${gw}/v1/llm/openai/whisper/models`, { headers: tok() })).status).toBe(200);
    expect(proxy.tunnels).toEqual([hostport]);
    expect(viaProxy.seen[0].path).toBe("/v1/models");
    const up = await fetch(`${gw}/v1/llm/openai/whisper/audio/transcriptions`, { method: "POST", headers: { "content-type": "multipart/form-data; boundary=zz", ...tok() }, body: Buffer.alloc(3 * 1024 * 1024, 1) });
    expect(up.status).toBe(200);
    expect(viaProxy.seen[1].body.length).toBe(3 * 1024 * 1024);
    expect(proxy.tunnels).toEqual([hostport, hostport]);
    expect((await fetch(`${gw}/v1/llm/openai/gemma/models`, { headers: tok() })).status).toBe(200);
    expect(proxy.tunnels).toHaveLength(2); // the direct upstream did not use it
    expect(direct.seen).toHaveLength(1);
  });

  it("the proxy is config only: a header or a query of the request cannot name one", async () => {
    const up = await upstream();
    const proxy = await fakeProxy();
    const gw = await gateway({ upstreams: { gemma: { url: up.url } } });
    await fetch(`${gw}/v1/llm/openai/gemma/models?proxy=${encodeURIComponent(proxy.url)}`, { headers: { ...tok(), "x-proxy": proxy.url, "x-forwarded-host": "evil.example" } });
    expect(proxy.tunnels).toEqual([]);
    expect(up.seen[0].path).toBe("/models"); // the query is not passed on either
  });

  it("a proxy that is down gives 502", async () => {
    const up = await upstream();
    const gone = await fakeProxy();
    const closed = servers.pop()!;
    await new Promise((r) => closed.close(r));
    const gw = await gateway({ upstreams: { gemma: { url: up.url, proxy: gone.url } } });
    expect((await fetch(`${gw}/v1/llm/openai/gemma/models`, { headers: tok() })).status).toBe(502);
    expect(up.seen).toHaveLength(0);
  });

  it("a proxy must be an http URL", () => {
    expect(() => parseUpstreams('{"a":{"url":"http://h/v1","proxy":"socks5://p:1"}}')).toThrow();
    expect(parseUpstreams('{"a":{"url":"http://h/v1","proxy":"http://p:3128"}}').a.proxy).toBe("http://p:3128");
  });
});
