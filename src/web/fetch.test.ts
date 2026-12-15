// TOOL-WEB-FETCH (agent.md in Tonoman Cloud): a public page opened from the worker, and nothing that
// is not public — checked on the address actually connected to, on every redirect.
import { webFetchAnswer } from "./fetch";
import { describe, it, expect, afterEach } from "vitest";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import type * as dns from "node:dns";
import { fetchPage, publicAddress, readable } from "./fetch";

const servers: http.Server[] = [];
afterEach(() => servers.splice(0).forEach((s) => s.close()));

/** A page on this machine. Reachable only because the test widens what is allowed to loopback. */
async function serve(handler: http.RequestListener): Promise<number> {
  const s = http.createServer(handler);
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  return (s.address() as AddressInfo).port;
}

/** Names resolve as the test says: `site.test` → loopback (where the test page is), `inside.test` →
 *  a private address. */
const resolve = ((host: string, _o: unknown, cb: (e: Error | null, a: dns.LookupAddress[]) => void) =>
  cb(null, [{ address: host === "inside.test" ? "10.1.2.3" : "127.0.0.1", family: 4 }])) as unknown as typeof dns.lookup;
const loopbackToo = (ip: string) => ip === "127.0.0.1" || publicAddress(ip);

describe("what may be opened", () => {
  it("TOOL-WEB-FETCH only public unicast addresses are public", () => {
    for (const ip of ["93.184.215.14", "8.8.8.8", "2606:4700::6810:84e5"]) expect(publicAddress(ip)).toBe(true);
    for (const ip of ["10.0.0.1", "172.16.5.4", "172.31.255.1", "192.168.1.1", "127.0.0.1", "169.254.169.254", "100.99.254.30", "0.0.0.0", "224.0.0.1", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1", "not an ip"]) {
      expect(publicAddress(ip), ip).toBe(false);
    }
    expect(publicAddress("172.32.0.1")).toBe(true);
  });

  it("TOOL-WEB-FETCH an IPv4 address inside IPv6 is judged as that IPv4 address, however it is written", () => {
    // `new URL("https://[::ffff:10.0.0.1]/").hostname` is `[::ffff:a00:1]` — the form a real request takes.
    expect(new URL("https://[::ffff:10.0.0.1]/").hostname).toBe("[::ffff:a00:1]");
    for (const ip of ["::ffff:0:7f00:1", "::ffff:0:a00:1", "::ffff:0:a9fe:a9fe", "::ffff:0:127.0.0.1", "::ffff:a00:1", "::ffff:7f00:1", "::ffff:a9fe:a9fe", "0:0:0:0:0:ffff:a00:1", "::a00:1", "64:ff9b::a00:1", "64:ff9b::808:808", "2002:a00:1::1", "2001:0:4136:e378::1", "0:0:0:0:0:0:0:1", "fe80::1%eth0"]) {
      expect(publicAddress(ip), ip).toBe(false);
    }
    for (const ip of ["::ffff:808:808", "::ffff:8.8.8.8", "2606:4700:4700::1111"]) expect(publicAddress(ip), ip).toBe(true);
  });

  it("TOOL-WEB-FETCH an internal address is refused before anything is sent", async () => {
    await expect(fetchPage("https://169.254.169.254/latest/meta-data/")).rejects.toThrow("is not on the public internet");
    await expect(fetchPage("https://[::1]:7233/")).rejects.toThrow("is not on the public internet");
    await expect(fetchPage("http://example.com/")).rejects.toThrow("only https");
    await expect(fetchPage("file:///etc/passwd")).rejects.toThrow("only https");
    await expect(fetchPage("https://user:pw@example.com/")).rejects.toThrow("login in it");
  });

  it("TOOL-WEB-FETCH a public-looking name that resolves inside is refused", async () => {
    await expect(fetchPage("https://inside.test/", { resolve })).rejects.toThrow("inside.test is not on the public internet");
  });

  it("TOOL-WEB-FETCH a redirect that leads inside is refused, however the first page looked", async () => {
    const port = await serve((_q, res) => {
      res.writeHead(302, { location: "http://inside.test/secret" });
      res.end();
    });
    await expect(fetchPage(`http://site.test:${port}/`, { resolve, allow: loopbackToo, allowHttp: true })).rejects.toThrow("inside.test is not on the public internet");
  });
});

describe("what comes back", () => {
  it("TOOL-WEB-FETCH a page comes back as its title, description and text, asked for the way a browser asks", async () => {
    let agent = "";
    const port = await serve((q, res) => {
      agent = String(q.headers["user-agent"]);
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<html><head><title>Priya Raman - Acme | Profile</title><meta property="og:description" content="Head of data &amp; AI · Location: Austin">
        <script>steal()</script><style>.x{}</style></head><body><h1>Priya Raman</h1><p>Builds data platforms.</p></body></html>`);
    });
    const p = await fetchPage(`http://site.test:${port}/in/priya`, { resolve, allow: loopbackToo, allowHttp: true });
    expect(agent).toMatch(/Mozilla\/5\.0/);
    expect(p).toMatchObject({ status: 200, title: "Priya Raman - Acme | Profile", description: "Head of data & AI · Location: Austin" });
    expect(p.text).toContain("Priya Raman\nBuilds data platforms.");
    expect(p.text).not.toContain("steal");
  });

  it("TOOL-WEB-FETCH a site that refuses is said as a refusal", async () => {
    const port = await serve((_q, res) => {
      res.writeHead(999);
      res.end();
    });
    await expect(fetchPage(`http://site.test:${port}/`, { resolve, allow: loopbackToo, allowHttp: true })).rejects.toThrow("the site refused (HTTP 999)");
  });

  it("TOOL-WEB-FETCH readable text keeps lines and drops markup", () => {
    expect(readable("<p>a&nbsp;b</p><div>c</div><!-- x -->").text).toBe("a b\nc");
  });
});

describe("webFetchAnswer: what `tonoman web fetch` prints (one text for the v1 broker and the v2 worker)", () => {
  const page = (text: string) => async () => ({ url: "https://example.test/a", status: 200, title: "A page", description: "About it", text });
  it("the address, the title and description, and the first 5000 characters; the rest is offered with --from", async () => {
    const a = await webFetchAnswer({ url: "https://example.test/a" }, page("x".repeat(12000)));
    expect(a.status).toBe(200);
    const lines = a.text.split("\n");
    expect(lines[0]).toBe("https://example.test/a (HTTP 200)");
    expect(lines).toContain("title: A page");
    expect(lines).toContain("description: About it");
    expect(a.text).toContain("… 7000 more characters: --from 5000");
    const b = await webFetchAnswer({ url: "https://example.test/a", from: 5000 }, page("x".repeat(12000)));
    expect(b.text).toContain("… 2000 more characters: --from 10000");
  });
  it("no page named is 400; a page that cannot be opened is 422 with the reason and no more", async () => {
    expect((await webFetchAnswer({}, page(""))).status).toBe(400);
    expect((await webFetchAnswer({ url: 7 }, page(""))).status).toBe(400);
    const e = await webFetchAnswer({ url: "http://10.0.0.1/" }, async () => { throw new Error("that address is not on the public internet"); });
    expect(e).toEqual({ status: 422, text: "Not opened: that address is not on the public internet." });
  });
  it("a start that is not a number is the start of the page", async () => {
    const a = await webFetchAnswer({ url: "https://example.test/a", from: "nope" }, page("hello"));
    expect(a.text.endsWith("hello")).toBe(true);
  });
});
