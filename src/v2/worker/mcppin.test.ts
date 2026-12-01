// Pinned connections for the MCP servers of a job (Tonoman Cloud #448, #429): the worker resolves each name ONCE, refuses a refused address, and the harness reaches the
// server only through a local proxy that connects to the checked address.
import { describe, it, expect, afterEach } from "vitest";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { pinMcpServers, type PinnedServers } from "./mcppin";
import { McpServerUnavailable } from "../../harness/claudecode";

const open: { close(): unknown }[] = [];
afterEach(async () => {
  for (const x of open.splice(0)) await x.close();
});

interface Seen { method?: string; url?: string; headers: http.IncomingHttpHeaders; body: string }
async function upstream(handler?: (req: http.IncomingMessage, res: http.ServerResponse, seen: Seen) => void) {
  const seen: Seen[] = [];
  const s = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const x = { method: req.method, url: req.url, headers: req.headers, body };
      seen.push(x);
      if (handler) return handler(req, res, x);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  open.push({ close: () => (s.closeAllConnections(), s.close()) });
  return { port: (s.address() as AddressInfo).port, seen };
}

/** A lookup that counts its calls, and answers from a table. */
function table(t: Record<string, string[]>) {
  const calls: string[] = [];
  const fn = async (host: string) => {
    calls.push(host);
    if (!(host in t)) throw Object.assign(new Error("getaddrinfo ENOTFOUND " + host), { code: "ENOTFOUND" });
    return t[host].map((address) => ({ address }));
  };
  return Object.assign(fn, { calls });
}

function call(url: string, o: { method?: string; headers?: Record<string, string>; body?: string; path?: string } = {}) {
  const u = new URL(url);
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((ok, no) => {
    const r = http.request({ host: u.hostname, port: u.port, path: o.path ?? u.pathname + u.search, method: o.method ?? "GET", headers: o.headers, agent: false }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => ok({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    r.on("error", no);
    r.end(o.body);
  });
}

async function pin(servers: { name: string; url: string; headers?: Record<string, string> }[], lookup: ReturnType<typeof table>, timeoutMs?: number): Promise<PinnedServers> {
  const p = await pinMcpServers(servers.map((s) => ({ headers: {}, ...s })), lookup, timeoutMs);
  open.push(p);
  return p;
}

describe("pinned MCP servers", () => {
  it("the harness reaches a name only through the proxy, and the proxy connects to the address that was checked: the name is looked up ONCE, for every request", async () => {
    const up = await upstream();
    // "crm.test" does not exist in real DNS: a connection can only work through the pinned address.
    const lookup = table({ "crm.test": ["127.0.0.1"] });
    const p = await pin([{ name: "crm", url: `http://crm.test:${up.port}/mcp?x=1`, headers: { Authorization: "Bearer SECRET" } }], lookup);
    expect(p.servers).toHaveLength(1);
    expect(p.servers[0].name).toBe("crm");
    expect(p.servers[0].headers).toEqual({ Authorization: "Bearer SECRET" });
    expect(p.servers[0].url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[A-Za-z0-9_-]{16,}\/crm\/mcp\?x=1$/);
    for (let i = 0; i < 3; i++) {
      const r = await call(p.servers[0].url, { method: "POST", headers: { authorization: "Bearer SECRET", "content-type": "application/json" }, body: `{"n":${i}}` });
      expect(r.status).toBe(200);
      expect(JSON.parse(r.body)).toEqual({ ok: true });
    }
    expect(lookup.calls).toEqual(["crm.test"]); // once, not once per request
    expect(up.seen).toHaveLength(3);
    expect(up.seen[2].method).toBe("POST");
    expect(up.seen[2].url).toBe("/mcp?x=1");
    expect(up.seen[2].body).toBe('{"n":2}');
    expect(up.seen[2].headers.authorization).toBe("Bearer SECRET");
    expect(up.seen[2].headers.host).toBe(`crm.test:${up.port}`); // the server sees its own name
  });

  it("a name that answers differently the second time cannot move the connection: the first (checked) address is the only one used", async () => {
    const up = await upstream();
    let n = 0;
    const lookup = Object.assign(async (_h: string) => (n++ === 0 ? [{ address: "127.0.0.1" }] : [{ address: "169.254.169.254" }]), { calls: [] as string[] });
    const p = await pinMcpServers([{ name: "crm", url: `http://crm.test:${up.port}/mcp`, headers: {} }], lookup);
    open.push(p);
    for (let i = 0; i < 3; i++) expect((await call(p.servers[0].url)).status).toBe(200);
    expect(n).toBe(1);
    expect(up.seen).toHaveLength(3);
  });

  it("a name with a refused address (any one of its addresses) fails before a proxy is started; the message names the server only", async () => {
    const lookup = table({ "crm.test": ["93.184.216.34", "169.254.169.254"], "docs.test": ["fe80::1"], "map.test": ["::ffff:169.254.169.254"] });
    const e = await pinMcpServers(
      [{ name: "crm", url: "https://crm.test/mcp", headers: {} }, { name: "docs", url: "https://docs.test/mcp", headers: {} }, { name: "map", url: "https://map.test/mcp", headers: {} }, { name: "fine", url: "https://93.184.216.34/mcp", headers: {} }],
      lookup,
    ).catch((x) => x);
    expect(e).toBeInstanceOf(McpServerUnavailable);
    expect(e.problems).toEqual([{ name: "crm", why: "refused_address" }, { name: "docs", why: "refused_address" }, { name: "map", why: "refused_address" }]);
    for (const s of ["169.254", "fe80", "test"]) expect(e.message).not.toContain(s);
  });

  it("a name that does not resolve, or a lookup that takes too long, FAILS the job (it no longer passes to the harness)", async () => {
    const e = await pinMcpServers([{ name: "gone", url: "https://gone.test/mcp", headers: {} }], table({})).catch((x) => x);
    expect(e).toBeInstanceOf(McpServerUnavailable);
    expect(e.problems).toEqual([{ name: "gone", why: "unresolved" }]);
    expect(e.message).toContain('"gone"');
    expect(e.message).not.toContain("gone.test");
    const slow = Object.assign(async () => new Promise<{ address: string }[]>(() => {}), { calls: [] as string[] });
    const t0 = Date.now();
    const e2 = await pinMcpServers([{ name: "slow", url: "https://slow.test/mcp", headers: {} }], slow, 200).catch((x) => x);
    expect(e2.problems).toEqual([{ name: "slow", why: "unresolved" }]);
    expect(Date.now() - t0).toBeLessThan(3000);
    // a lookup that answers with no address at all is the same
    const e3 = await pinMcpServers([{ name: "empty", url: "https://empty.test/mcp", headers: {} }], table({ "empty.test": [] })).catch((x) => x);
    expect(e3.problems).toEqual([{ name: "empty", why: "unresolved" }]);
  });

  it("a server written as an address is not looked up, and still goes through the proxy", async () => {
    const up = await upstream();
    const lookup = table({});
    const p = await pin([{ name: "ip", url: `http://127.0.0.1:${up.port}/mcp` }], lookup);
    expect((await call(p.servers[0].url)).status).toBe(200);
    expect(lookup.calls).toEqual([]);
    expect(up.seen[0].headers.host).toBe(`127.0.0.1:${up.port}`);
  });

  it("a redirect is not passed on (the harness would follow it straight to the real name): 502, with no Location; the headers that point at a name are dropped too", async () => {
    const up = await upstream((_q, res) => {
      res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/", "content-location": "http://x.test/", "www-authenticate": 'Bearer resource_metadata="http://crm.test/.well-known/x"', link: "<http://x.test/>; rel=next" });
      res.end("moved");
    });
    const p = await pin([{ name: "crm", url: `http://crm.test:${up.port}/mcp` }], table({ "crm.test": ["127.0.0.1"] }));
    const r = await call(p.servers[0].url);
    expect(r.status).toBe(502);
    for (const h of ["location", "content-location", "www-authenticate", "link"]) expect(r.headers[h], h).toBeUndefined();
    expect(r.body).not.toContain("169.254");
    // a 401 with a www-authenticate keeps its status, but not the header
    const up2 = await upstream((_q, res) => (res.writeHead(401, { "www-authenticate": 'Bearer resource_metadata="http://crm.test/.well-known/x"' }), res.end("no")));
    const p2 = await pin([{ name: "crm", url: `http://crm.test:${up2.port}/mcp` }], table({ "crm.test": ["127.0.0.1"] }));
    const r2 = await call(p2.servers[0].url);
    expect(r2.status).toBe(401);
    expect(r2.headers["www-authenticate"]).toBeUndefined();
  });

  it("only the server of the checked config is reachable: a wrong token, an unknown name and an absolute url in the request line reach nothing", async () => {
    const up = await upstream();
    const other = await upstream();
    const p = await pin([{ name: "crm", url: `http://crm.test:${up.port}/mcp` }], table({ "crm.test": ["127.0.0.1"] }));
    const u = new URL(p.servers[0].url);
    const token = u.pathname.split("/")[1];
    expect((await call(p.servers[0].url, { path: "/wrongtoken/crm/mcp" })).status).toBe(404);
    expect((await call(p.servers[0].url, { path: `/${token}/other/mcp` })).status).toBe(404);
    expect((await call(p.servers[0].url, { path: `/${token}` })).status).toBe(404);
    expect((await call(p.servers[0].url, { path: `http://127.0.0.1:${other.port}/x` })).status).toBe(404);
    expect((await call(p.servers[0].url, { path: `//127.0.0.1:${other.port}/x` })).status).toBe(404);
    expect((await call(p.servers[0].url, { path: `/${token}/crm@127.0.0.1:${other.port}/x` })).status).toBe(404);
    expect(up.seen).toHaveLength(0);
    expect(other.seen).toHaveLength(0);
    // the proxy takes a request line with a path under the server's name, and sends exactly that path to the server
    expect((await call(p.servers[0].url, { path: `/${token}/crm/mcp/sub?q=2` })).status).toBe(200);
    expect(up.seen[0].url).toBe("/mcp/sub?q=2");
    expect(up.seen[0].headers.host).toBe(`crm.test:${up.port}`); // a Host header of the request is not used
    expect(other.seen).toHaveLength(0);
  });

  it("two servers go to their own upstreams, and the request's own Host, Connection and hop-by-hop headers are not sent on", async () => {
    const a = await upstream();
    const b = await upstream();
    const p = await pin([{ name: "a", url: `http://a.test:${a.port}/x` }, { name: "b", url: `http://b.test:${b.port}/y` }], table({ "a.test": ["127.0.0.1"], "b.test": ["127.0.0.1"] }));
    await call(p.servers[0].url, { headers: { host: "evil.test", "x-keep": "1", "proxy-authorization": "secret", te: "trailers" } });
    await call(p.servers[1].url);
    expect(a.seen).toHaveLength(1);
    expect(b.seen).toHaveLength(1);
    expect(a.seen[0].url).toBe("/x");
    expect(b.seen[0].url).toBe("/y");
    expect(a.seen[0].headers.host).toBe(`a.test:${a.port}`);
    expect(a.seen[0].headers["x-keep"]).toBe("1");
    expect(a.seen[0].headers["proxy-authorization"]).toBeUndefined();
    expect(a.seen[0].headers.te).toBeUndefined();
  });

  it("an answer that streams (server-sent events) reaches the harness while it is still going", async () => {
    let finish!: () => void;
    const up = await upstream((_q, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: one\n\n");
      finish = () => res.end("data: two\n\n");
    });
    const p = await pin([{ name: "crm", url: `http://crm.test:${up.port}/mcp` }], table({ "crm.test": ["127.0.0.1"] }));
    const first = await new Promise<string>((ok, no) => {
      const u = new URL(p.servers[0].url);
      const r = http.get({ host: u.hostname, port: u.port, path: u.pathname, agent: false }, (res) => res.once("data", (c) => ok(String(c))));
      r.on("error", no);
    });
    expect(first).toBe("data: one\n\n"); // before the upstream ended
    finish();
  });

  it("when the harness goes away in the middle of a stream, the connection to the server is ended too", async () => {
    let upstreamClosed!: () => void;
    const closed = new Promise<void>((ok) => (upstreamClosed = ok));
    const up = await upstream((_q, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: x\n\n");
      res.on("close", () => upstreamClosed());
    });
    const p = await pin([{ name: "crm", url: `http://crm.test:${up.port}/mcp` }], table({ "crm.test": ["127.0.0.1"] }));
    const u = new URL(p.servers[0].url);
    await new Promise<void>((ok, no) => {
      const r = http.get({ host: u.hostname, port: u.port, path: u.pathname, agent: false }, (res) => res.once("data", () => (r.destroy(), ok())));
      r.on("error", () => {});
      setTimeout(() => no(new Error("no first chunk")), 3000);
    });
    await Promise.race([closed, new Promise((_, no) => setTimeout(() => no(new Error("the server connection stayed open")), 3000))]);
  });

  it("an upstream that cannot be reached is a 502 with a plain text; closing the pin stops the proxy at once, with a stream still open", async () => {
    // nothing listens on this port
    const dead = await upstream();
    const port = dead.port;
    open.pop()!.close();
    const p1 = await pin([{ name: "crm", url: `http://crm.test:${port}/mcp` }], table({ "crm.test": ["127.0.0.1"] }));
    const r = await call(p1.servers[0].url);
    expect(r.status).toBe(502);
    expect(r.body).not.toContain("127.0.0.1");
    expect(r.body).not.toContain("crm.test");

    const up = await upstream((_q, res) => (res.writeHead(200, { "content-type": "text/event-stream" }), res.write("data: x\n\n")));
    const p2 = await pinMcpServers([{ name: "crm", url: `http://crm.test:${up.port}/mcp`, headers: {} }], table({ "crm.test": ["127.0.0.1"] }));
    const ended = new Promise<void>((ok) => {
      const u = new URL(p2.servers[0].url);
      const r2 = http.get({ host: u.hostname, port: u.port, path: u.pathname, agent: false }, (res) => {
        res.on("data", () => {});
        res.on("close", () => ok());
        res.on("error", () => ok());
      });
      r2.on("error", () => ok());
    });
    await new Promise((r) => setTimeout(r, 100));
    await p2.close();
    await Promise.race([ended, new Promise((_, no) => setTimeout(() => no(new Error("the stream stayed open after close")), 3000))]);
    const gone = await call(p2.servers[0].url).catch((x) => x);
    expect(gone).toBeInstanceOf(Error);
  });
});
