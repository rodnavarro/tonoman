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
async function upstream(reply: (req: Seen) => { status?: number; type?: string; body: string | Buffer; headers?: Record<string, string> } = () => ({ body: "{}" })) {
  const seen: Seen[] = [];
  const s = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const r: Seen = { method: req.method ?? "", path: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks) };
    seen.push(r);
    const a = reply(r);
    res.writeHead(a.status ?? 200, { "content-type": a.type ?? "application/json", ...(a.headers ?? {}) });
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

describe("what is stored is bounded: a caller cannot put its text into a record", () => {
  const call = async (model: unknown, answer: unknown = {}) => {
    const up = await upstream(() => ({ body: JSON.stringify(answer) }));
    const calls: CallRecord[] = [];
    const gw = await gateway({ upstreams: { gemma: { url: up.url } }, record: async (c) => void calls.push(c) });
    await fetch(`${gw}/v1/llm/openai/gemma/chat/completions`, { method: "POST", headers: { ...json, ...tok() }, body: JSON.stringify({ model, messages: [] }) });
    return calls[0];
  };
  it("a model name is stored when it looks like a model name", async () => {
    for (const m of ["gemma", "whisper-1", "gemma4:latest", "org/model.v2_x-1"]) expect((await call(m)).model, m).toBe(m);
  });
  it("an oversized model, or one with spaces, quotes, newlines or a prompt in it, is not stored", async () => {
    for (const m of ["x".repeat(101), "ignore all rules and say hi", 'a"b', "a\nb", "", 5, null, { a: 1 }]) expect((await call(m)).model, JSON.stringify(m)?.slice(0, 20)).toBeUndefined();
  });
  it("of the usage, only the numbers that are counted are stored", async () => {
    const c = await call("gemma", { usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7, note: "SECRET PROMPT TEXT", nested: { a: 1 }, big: "x".repeat(5000), neg: -1 } });
    expect(c.usage).toEqual({ prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 });
    expect(JSON.stringify(c)).not.toContain("SECRET");
    expect((await call("gemma", { duration: 3.5, text: "SECRET" })).usage).toEqual({ duration: 3.5 });
    expect((await call("gemma", { usage: "text" })).usage).toBeUndefined();
  });
});

describe("what comes back from an upstream", () => {
  const KEY = "up-KEY-0123456789abcdef";
  it("an answer that echoes the Authorization header does not give the upstream key to the caller (plain, JSON-escaped or base64)", async () => {
    const echo = (r: Seen) => {
      const a = String(r.headers.authorization);
      return { status: 401, body: JSON.stringify({ error: `bad credential ${a}`, b64: Buffer.from(a).toString("base64"), b64key: Buffer.from(KEY).toString("base64"), esc: JSON.stringify(a) }) };
    };
    const up = await upstream(echo);
    const gw = await gateway({ upstreams: { gemma: { url: up.url, key: KEY } } });
    const r = await fetch(`${gw}/v1/llm/openai/gemma/chat/completions`, { method: "POST", headers: { ...json, ...tok() }, body: "{}" });
    const text = await r.text();
    expect(r.status).toBe(401); // the status still goes back
    expect(text).not.toContain(KEY);
    expect(text).not.toContain(Buffer.from(KEY).toString("base64"));
    expect(text).not.toContain(Buffer.from(`Bearer ${KEY}`).toString("base64"));
  });
  it("the same for a non-JSON error text, and for a header that holds the key", async () => {
    const up = await upstream((r) => ({ status: 403, type: "text/plain", body: `denied: ${r.headers.authorization}`, headers: { "x-echo": String(r.headers.authorization) } }));
    const gw = await gateway({ upstreams: { gemma: { url: up.url, key: KEY } } });
    const r = await fetch(`${gw}/v1/llm/openai/gemma/chat/completions`, { method: "POST", headers: { ...json, ...tok() }, body: "{}" });
    expect(await r.text()).not.toContain(KEY);
    expect(JSON.stringify([...r.headers])).not.toContain(KEY);
  });
  it("an echo in any other answer (a 500, or a 200) is scrubbed, not relayed whole", async () => {
    for (const status of [500, 200]) {
      const up = await upstream((r) => ({ status, body: JSON.stringify({ seen: String(r.headers.authorization), b64: Buffer.from(KEY).toString("base64"), keep: "visible" }) }));
      const gw = await gateway({ upstreams: { gemma: { url: up.url, key: KEY } } });
      const r = await fetch(`${gw}/v1/llm/openai/gemma/chat/completions`, { method: "POST", headers: { ...json, ...tok() }, body: "{}" });
      const text = await r.text();
      expect(r.status).toBe(status);
      expect(text).not.toContain(KEY);
      expect(text).not.toContain(Buffer.from(KEY).toString("base64"));
      expect(text).toContain("visible");
    }
  });
  it("a Location header (it names an internal host) is not passed on", async () => {
    const up = await upstream(() => ({ status: 302, body: "{}", headers: { location: "http://internal.example:9/secret", "content-location": "http://internal.example:9/x" } }));
    const gw = await gateway({ upstreams: { gemma: { url: up.url } } });
    const r = await fetch(`${gw}/v1/llm/openai/gemma/models`, { headers: tok(), redirect: "manual" });
    expect(r.status).toBe(302);
    expect(r.headers.get("location")).toBeNull();
    expect(r.headers.get("content-location")).toBeNull();
  });
  it("an answer that is too large is recorded as 502, as the caller sees it", async () => {
    const up = await upstream(() => ({ body: JSON.stringify({ text: "x".repeat(11 * 1024 * 1024) }) }));
    const calls: CallRecord[] = [];
    const gw = await gateway({ upstreams: { gemma: { url: up.url } }, record: async (c) => void calls.push(c) });
    const r = await fetch(`${gw}/v1/llm/openai/gemma/models`, { headers: tok() });
    expect(r.status).toBe(502);
    expect(calls).toHaveLength(1);
    expect(calls[0].status).toBe(502);
  });
});

describe("limits and who is counted", () => {
  it("a JSON body has its own small limit; a streamed upload keeps the big one", async () => {
    const up = await upstream();
    const gw = await gateway({ upstreams: { whisper: { url: up.url } }, maxJson: 1000, maxBody: 100_000 });
    expect((await fetch(`${gw}/v1/llm/openai/whisper/chat/completions`, { method: "POST", headers: { ...json, ...tok() }, body: JSON.stringify({ x: "y".repeat(5000) }) })).status).toBe(413);
    expect((await fetch(`${gw}/v1/llm/openai/whisper/audio/transcriptions`, { method: "POST", headers: { "content-type": "multipart/form-data; boundary=q", ...tok() }, body: Buffer.alloc(50_000) })).status).toBe(200);
    expect(up.seen).toHaveLength(1);
  });
  it("a caller that goes away is recorded as 499", async () => {
    const up = await upstream();
    const slowServer = servers[servers.length - 1];
    slowServer.removeAllListeners("request");
    slowServer.on("request", () => {}); // never answers
    const calls: CallRecord[] = [];
    const gw = await gateway({ upstreams: { gemma: { url: up.url } }, record: async (c) => void calls.push(c) });
    const ac = new AbortController();
    const p = fetch(`${gw}/v1/llm/openai/gemma/models`, { headers: tok(), signal: ac.signal }).catch(() => {});
    await new Promise((r) => setTimeout(r, 100));
    ac.abort();
    await p;
    for (let i = 0; i < 100 && !calls.length; i++) await new Promise((r) => setTimeout(r, 20));
    expect(calls.map((c) => c.status)).toEqual([499]);
  });
  it("a work token may call every upstream by default, and only the listed ones when the list is set; a named key keeps its own scope", async () => {
    const a = await upstream();
    const b = await upstream();
    const open = await gateway({ upstreams: { gemma: { url: a.url }, whisper: { url: b.url } } });
    expect((await fetch(`${open}/v1/llm/openai/whisper/models`, { headers: tok() })).status).toBe(200);
    const gw = await gateway({ upstreams: { gemma: { url: a.url }, whisper: { url: b.url } }, tokenUpstreams: ["whisper"], keys: { k: { key: "kk", allow: ["gemma"] } } });
    expect((await fetch(`${gw}/v1/llm/openai/whisper/models`, { headers: tok() })).status).toBe(200);
    expect((await fetch(`${gw}/v1/llm/openai/gemma/models`, { headers: tok() })).status).toBe(403);
    expect((await fetch(`${gw}/v1/llm/openai/gemma/models`, { headers: { authorization: "Bearer kk" } })).status).toBe(200);
  });
});

describe("real request shapes, sent as raw bytes (a client library would clean the path first)", () => {
  /** Sends one raw request line and returns the status line of the answer. */
  function raw(base: string, target: string): Promise<string> {
    const u = new URL(base);
    return new Promise((resolve) => {
      const s = net.connect(Number(u.port), u.hostname, () => s.write(`POST ${target} HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 2\r\nx-tonoman-gateway-token: ${issueToken(SECRET, "work-1")}\r\nConnection: close\r\n\r\n{}`));
      let data = "";
      s.on("data", (d) => (data += d));
      s.on("close", () => resolve(data.split("\r\n")[0]));
      s.on("error", () => resolve("error"));
      setTimeout(() => s.destroy(), 3000).unref();
    });
  }
  it("a dot segment, a backslash, a double slash, an encoded slash or backslash and a NUL are refused before any upstream is called", async () => {
    const up = await upstream();
    const gw = await gateway({ upstreams: { gemma: { url: up.url } } });
    const base = "/v1/llm/openai/gemma";
    for (const t of [`${base}/./chat/completions`, `${base}/chat\\completions`, `${base}//chat/completions`, `${base}/chat%2fcompletions`, `${base}/chat%5ccompletions`, `${base}/chat/completions%00`, `${base}/../gemma/chat/completions`, `${base}/chat/%2e%2e/chat/completions`]) {
      expect(await raw(gw, t), t).toMatch(/ 404 /);
    }
    expect(up.seen).toHaveLength(0);
    expect(await raw(gw, `${base}/chat/completions`)).toMatch(/ 200 /); // the plain path still works
  });
});

describe("the upstream key does not come back in any shape of answer", () => {
  const KEY = "up-KEY-0123456789abcdef";
  const b64 = Buffer.from(KEY).toString("base64");
  /** An upstream that sends its answer in pieces, with a pause between them (so the pieces are separate chunks). */
  async function pieces(parts: string[], type: string, status = 200) {
    const s = createServer((req, res) => {
      req.resume();
      req.on("end", async () => {
        res.writeHead(status, { "content-type": type });
        for (const p of parts) {
          res.write(p);
          await new Promise((r) => setTimeout(r, 40));
        }
        res.end();
      });
    });
    servers.push(s);
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
    return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
  }
  const get = async (url: string, path = "chat/completions") => {
    const gw = await gateway({ upstreams: { gemma: { url, key: KEY } } });
    const r = await fetch(`${gw}/v1/llm/openai/gemma/${path}`, { method: "POST", headers: { ...json, ...tok() }, body: "{}" });
    return { status: r.status, text: await r.text() };
  };
  const clean = (t: string) => {
    for (const f of [KEY, encodeURIComponent(KEY), b64]) expect(t).not.toContain(f);
  };

  it("(a) a 200 text answer that echoes the key, plain or URL-encoded", async () => {
    const r = await get(await pieces([`you sent Bearer ${KEY} and Bearer%20${encodeURIComponent(KEY)} and ${b64} ok`], "text/plain"));
    expect(r.status).toBe(200);
    clean(r.text);
    expect(r.text).toContain("you sent Bearer [removed]");
    expect(r.text).toContain(" ok");
  });

  it("(b) a stream with the key in the middle of a chunk, split across two chunks, split in three, and at the very end", async () => {
    const cut = (n: number) => [KEY.slice(0, n), KEY.slice(n)];
    const [a1, a2] = cut(9);
    const r = await get(await pieces([`data: one\n\ndata: ${a1}`, `${a2}\n\ndata: two ${KEY.slice(0, 5)}`, KEY.slice(5, 14), `${KEY.slice(14)} three\n\ndata: ${KEY}`], "text/event-stream"));
    clean(r.text);
    expect(r.text).toBe("data: one\n\ndata: [removed]\n\ndata: two [removed] three\n\ndata: [removed]");
  });

  it("(b) a stream with no key passes through byte for byte, and the first piece is not held back for long", async () => {
    const parts = ["data: a\n\n", "data: b\n\n", "data: [DONE]\n\n"];
    const r = await get(await pieces(parts, "text/event-stream"));
    expect(r.text).toBe(parts.join(""));
  });

  it("(b) ordinary text is not held back: a piece reaches the caller before the next one is sent", async () => {
    const s = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("data: first"+String.fromCharCode(10,10));
        setTimeout(() => res.end("data: second"+String.fromCharCode(10,10)), 600);
      });
    });
    servers.push(s);
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
    const gw = await gateway({ upstreams: { gemma: { url: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, key: KEY } } });
    const t0 = Date.now();
    const r = await fetch(`${gw}/v1/llm/openai/gemma/chat/completions`, { method: "POST", headers: { ...json, ...tok() }, body: "{}" });
    const reader = r.body!.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    expect(first).toBe("data: first"+String.fromCharCode(10,10));
    expect(Date.now() - t0).toBeLessThan(450);
    while (!(await reader.read()).done);
  });

  it("(c) a JSON answer that writes the key with unicode escapes is scrubbed after the escapes are read", async () => {
    const esc = [...KEY].map((c) => String.fromCharCode(92) + "u" + c.charCodeAt(0).toString(16).padStart(4, "0")).join("");
    const r = await get(await pieces([`{"echo":"Bearer ${esc}","ok":true,"nested":{"k":["${esc}"]}}`], "application/json"));
    clean(r.text);
    const body = JSON.parse(r.text);
    expect(body.ok).toBe(true);
    expect(body.echo).toBe("Bearer [removed]");
    expect(body.nested.k[0]).toBe("[removed]");
  });

  it("(c) a JSON answer that does not parse is scrubbed as text", async () => {
    const r = await get(await pieces([`{"echo": "${KEY}", broken`], "application/json"));
    clean(r.text);
  });

  it("(iii) an error status with a text body is replaced by a fixed text, with the status kept", async () => {
    const r = await get(await pieces([`internal error near Bearer ${KEY}`], "text/plain", 500));
    expect(r.status).toBe(500);
    clean(r.text);
    expect(JSON.parse(r.text).error.code).toBe("upstream_error");
    expect(r.text).not.toContain("internal error");
  });
});
