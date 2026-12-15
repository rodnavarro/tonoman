// An `https` MCP server through the pinned connection (Tonoman Cloud #448): the worker connects to the address that was checked, and the TLS handshake still uses the server's own NAME
// (SNI and certificate), never the address. A generated self-signed certificate is the trust of the test (the `ca` option); the real worker trusts the system's roots.
import { describe, it, expect, afterEach } from "vitest";
import * as http from "node:http";
import * as https from "node:https";
import type { AddressInfo } from "node:net";
import { X509Certificate } from "node:crypto";
import { pinMcpServers, type PinnedServers } from "./mcppin";
import { selfSignedCert } from "./testcert";

const open: { close(): unknown }[] = [];
afterEach(async () => {
  for (const x of open.splice(0)) await x.close();
});

async function tlsUpstream(certName: string) {
  const { cert, key } = selfSignedCert(certName);
  const seen: { host?: string; sni?: string }[] = [];
  const s = https.createServer({ cert, key }, (req, res) => {
    seen.push({ host: req.headers.host, sni: (req.socket as unknown as { servername?: string }).servername });
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"ok":true}');
  });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  open.push({ close: () => (s.closeAllConnections(), s.close()) });
  return { port: (s.address() as AddressInfo).port, cert, seen };
}
const get = (url: string) =>
  new Promise<{ status: number; body: string }>((ok, no) => {
    const u = new URL(url);
    http.get({ host: u.hostname, port: u.port, path: u.pathname, agent: false }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => ok({ status: res.statusCode ?? 0, body }));
    }).on("error", no);
  });
const lookup = async () => [{ address: "127.0.0.1" }];

describe("the certificate generator of the tests", () => {
  it("makes a certificate that Node reads, for the name asked", () => {
    const { cert } = selfSignedCert("crm.test");
    const x = new X509Certificate(cert);
    expect(x.subjectAltName).toBe("DNS:crm.test");
    expect(x.checkHost("crm.test")).toBe("crm.test");
    expect(x.checkHost("other.test")).toBeUndefined();
  });
});

describe("https through the pin", () => {
  it("the handshake uses the server's NAME (SNI and certificate) while the connection goes to the checked address; the server sees its own Host", async () => {
    const up = await tlsUpstream("crm.test");
    const pins: PinnedServers = await pinMcpServers([{ name: "crm", url: `https://crm.test:${up.port}/mcp`, headers: {} }], lookup, 5000, { ca: up.cert });
    open.push(pins);
    const r = await get(pins.servers[0].url);
    expect(r).toEqual({ status: 200, body: '{"ok":true}' });
    expect(up.seen).toEqual([{ host: `crm.test:${up.port}`, sni: "crm.test" }]);
  });
  it("a certificate that is not for the server's name is refused (502), even though the connection reached the right address: the check is on the name, not on the address", async () => {
    const up = await tlsUpstream("other.test"); // the certificate of ANOTHER name, trusted by the test
    const pins = await pinMcpServers([{ name: "crm", url: `https://crm.test:${up.port}/mcp`, headers: {} }], lookup, 5000, { ca: up.cert });
    open.push(pins);
    const r = await get(pins.servers[0].url);
    expect(r.status).toBe(502);
    expect(r.body).not.toContain("other.test");
    expect(up.seen).toEqual([]); // the request never reached the application
  });
  it("a certificate that is not trusted is refused (502): with no `ca` the system's roots are used, and a self-signed one is not among them", async () => {
    const up = await tlsUpstream("crm.test");
    const pins = await pinMcpServers([{ name: "crm", url: `https://crm.test:${up.port}/mcp`, headers: {} }], lookup, 5000);
    open.push(pins);
    expect((await get(pins.servers[0].url)).status).toBe(502);
    expect(up.seen).toEqual([]);
  });
});
