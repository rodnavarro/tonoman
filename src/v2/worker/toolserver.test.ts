// The worker's loopback server for the tools of a turn (docs/v2/contract.md, "Tools of a turn": `tonoman plaud`, `calendar`, `meeting-recap`). The `tonoman` command of a v2 turn
// sends the turn token to it. The worker cannot check a turn token's signature (it has no key), so a token works only while a run that holds it has been granted here.
import { describe, it, expect, afterEach, vi } from "vitest";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import type { AddressInfo } from "node:net";
import { FAILURE_SENTENCE, ToolFailure, type FailureClass } from "../../toolfailure";
import { PROBES } from "../../safereason.probes";
import { startLocalTools, currentTurnToken, currentTurnApi, currentTurnFiles, claimsOf, type LocalTools } from "./toolserver";

const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
const token = (c: Partial<{ agent: string; user: string; exp: number; turn: string }> = {}) =>
  `tt1.${b64({ v: 1, pool: "p1", agent: "g-ana", user: "UANA", turn: "w1", iat: 1, exp: Math.floor(Date.now() / 1000) + 600, ...c })}.c2ln`;

const NL = String.fromCharCode(10);
let tools: LocalTools | undefined;
afterEach(async () => {
  await tools?.close();
  tools = undefined;
});

const calls: { guid: string; speaker: string; group: string; command: string; body: Record<string, unknown>; seen: string | undefined; api: string | undefined }[] = [];
async function start() {
  calls.length = 0;
  tools = await startLocalTools({
    call: async (guid, speaker, group, command, body) => {
      calls.push({ guid, speaker, group, command, body, seen: currentTurnToken(), api: currentTurnApi() });
      return command === "boom" ? { status: 500, text: "it broke" } : { status: 200, text: `ok ${group} ${command}` };
    },
  });
  return tools;
}
function post(url: string, path: string, o: { token?: string; method?: string; body?: string | Buffer; headers?: Record<string, string> } = {}) {
  const u = new URL(url);
  return new Promise<{ status: number; text: string }>((ok, no) => {
    const r = http.request({ host: u.hostname, port: u.port, path, method: o.method ?? "POST", headers: { ...(o.token ? { authorization: `Bearer ${o.token}` } : {}), "content-type": "application/json", ...(o.headers ?? {}) }, agent: false }, (res) => {
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => ok({ status: res.statusCode ?? 0, text }));
    });
    r.on("error", no);
    r.end(o.body ?? "{}");
  });
}

describe("claimsOf", () => {
  it("reads the agent, the person and the expiry of a turn token, and refuses what is not one", () => {
    expect(claimsOf(token({ agent: "g1", user: "U9", exp: 123 }))).toEqual({ agent: "g1", user: "U9", exp: 123 });
    for (const bad of ["", "x", "tt1.x.y", "tt1.e30.y", `tt1.${b64({ agent: "a" })}.y`, `tt1.${b64({ agent: "a", user: "u", exp: "soon" })}.y`, "tt2." + token().slice(4)]) expect(claimsOf(bad), bad).toBeUndefined();
  });
});

describe("the loopback server of the tools of a turn", () => {
  it("listens on the loopback only", async () => {
    const t = await start();
    expect(new URL(t.url).hostname).toBe("127.0.0.1");
  });
  it("a granted token reaches the tool as the agent and the person its claims name, and the body is passed on; the answer is the tool's text and status", async () => {
    const t = await start();
    const tk = token();
    t.grant(tk, ["plaud", "calendar"], "http://cloud.example.test");
    const r = await post(t.url, "/tool/plaud/list", { token: tk, body: JSON.stringify({ login: "mine" }) });
    expect(r).toEqual({ status: 200, text: "ok plaud list" });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ guid: "g-ana", speaker: "UANA", group: "plaud", command: "list", body: { login: "mine" }, seen: tk, api: "http://cloud.example.test" }); // the tool's own code can read whose turn it is
    expect(await post(t.url, "/tool/calendar/boom", { token: tk })).toEqual({ status: 500, text: "it broke" });
    expect(currentTurnToken()).toBeUndefined(); // not outside a call
  });
  it("who the call is for comes from the token's claims only: a body that names another person or agent changes nothing", async () => {
    const t = await start();
    const tk = token();
    t.grant(tk, ["plaud"]);
    await post(t.url, "/tool/plaud/list", { token: tk, body: JSON.stringify({ user: "UEVE", speaker: "UEVE", agent: "g-bob", agentGuid: "g-bob", login: "mine" }) });
    expect(calls[0]).toMatchObject({ guid: "g-ana", speaker: "UANA" });
  });
  it("`POST /web/fetch` is the web fetch tool (group web, command fetch): the same grants and limits; no other path without /tool/ is a tool", async () => {
    const t = await start();
    const tk = token();
    t.grant(tk, ["web"]);
    expect(await post(t.url, "/web/fetch", { token: tk, body: JSON.stringify({ url: "https://example.test/" }) })).toEqual({ status: 200, text: "ok web fetch" });
    expect(calls[0]).toMatchObject({ group: "web", command: "fetch", body: { url: "https://example.test/" } });
    const other = token({ turn: "w2" });
    t.grant(other, ["plaud"]);
    expect((await post(t.url, "/web/fetch", { token: other })).status).toBe(403); // an agent without web fetch
    for (const p of ["/web/other", "/web", "/web/fetch/x", "/plaud/list", "/receipts", "/receipts/other", "/receipts/totals/x"]) expect((await post(t.url, p, { token: tk })).status, p).toBe(404);
    expect(calls).toHaveLength(1);
  });
  it("`POST /receipts/totals` and `/receipts/file` are the receipts tool (group receipts), with the same grants", async () => {
    const t = await start();
    const tk = token();
    t.grant(tk, ["receipts"]);
    expect(await post(t.url, "/receipts/totals", { token: tk, body: "{}" })).toEqual({ status: 200, text: "ok receipts totals" });
    expect((await post(t.url, "/receipts/file", { token: tk })).status).toBe(200);
    const other = token({ turn: "w3" });
    t.grant(other, ["web"]);
    expect((await post(t.url, "/receipts/totals", { token: other })).status).toBe(403);
    expect(calls.map((c) => c.group + "/" + c.command)).toEqual(["receipts/totals", "receipts/file"]);
  });
  it("the files of a turn belong to its token: two granted tokens at once see only their own list, and a token with none sees none", async () => {
    const seenFiles: Record<string, string[]> = {};
    tools = await startLocalTools({ call: async (_g, speaker) => ((seenFiles[speaker] = currentTurnFiles()), { status: 200, text: "ok" }) });
    const a = token({ user: "UA", turn: "wa" });
    const b = token({ user: "UB", turn: "wb" });
    const c = token({ user: "UC", turn: "wc" });
    tools.grant(a, ["plaud"], undefined, ["/turns/a/one.jpg"]);
    tools.grant(b, ["plaud"], undefined, ["/turns/b/two.jpg", "/turns/b/three.jpg"]);
    tools.grant(c, ["plaud"]);
    await Promise.all([a, b, c].map((tk) => post(tools!.url, "/tool/plaud/list", { token: tk })));
    expect(seenFiles).toEqual({ UA: ["/turns/a/one.jpg"], UB: ["/turns/b/two.jpg", "/turns/b/three.jpg"], UC: [] });
  });
  it("a token that was never granted, one that is released, one that is past its expiry, and a request with no token get 401, and reach nothing", async () => {
    const t = await start();
    const tk = token();
    expect((await post(t.url, "/tool/plaud/list", { token: tk })).status).toBe(401);
    const release = t.grant(tk, ["plaud"]);
    expect((await post(t.url, "/tool/plaud/list", { token: tk })).status).toBe(200);
    release();
    expect((await post(t.url, "/tool/plaud/list", { token: tk })).status).toBe(401);
    const old = token({ exp: Math.floor(Date.now() / 1000) - 5 });
    t.grant(old, ["plaud"]);
    expect((await post(t.url, "/tool/plaud/list", { token: old })).status).toBe(401);
    t.grant(tk, ["plaud"]);
    expect((await post(t.url, "/tool/plaud/list")).status).toBe(401);
    expect((await post(t.url, "/tool/plaud/list", { token: "tt1.nonsense" })).status).toBe(401);
    expect(calls).toHaveLength(1);
  });
  it("two runs of one turn at the same time: the token works until the last of them has ended, and a release twice takes back only one", async () => {
    const t = await start();
    const tk = token();
    const r1 = t.grant(tk, ["plaud"]);
    const r2 = t.grant(tk, ["plaud"]);
    r1();
    r1();
    expect((await post(t.url, "/tool/plaud/list", { token: tk })).status).toBe(200);
    r2();
    expect((await post(t.url, "/tool/plaud/list", { token: tk })).status).toBe(401);
  });
  it("a token cannot be used for a group the agent was not granted (403), and the grant of one turn is not the grant of another", async () => {
    const t = await start();
    const a = token({ turn: "w1" });
    const b = token({ turn: "w2", agent: "g-bob" });
    t.grant(a, ["plaud"]);
    t.grant(b, ["calendar"]);
    expect((await post(t.url, "/tool/meeting-recap/file", { token: a })).status).toBe(403);
    expect((await post(t.url, "/tool/calendar/list", { token: a })).status).toBe(403);
    expect((await post(t.url, "/tool/plaud/list", { token: b })).status).toBe(403);
    expect((await post(t.url, "/tool/calendar/list", { token: b })).status).toBe(200);
    expect(calls.map((c) => c.guid)).toEqual(["g-bob"]);
  });
  it("only POST /tool/<group>/<command>: anything else is refused before the token is looked at, and an absolute url or an odd path reaches nothing", async () => {
    const t = await start();
    const tk = token();
    t.grant(tk, ["plaud"]);
    expect((await post(t.url, "/tool/plaud/list", { token: tk, method: "GET" })).status).toBe(405);
    for (const p of ["/", "/tool", "/tool/plaud", "/tool/plaud/list/x", "/tool//list", "/tool/plaud/../x", "/tool/Plaud/list", "http://127.0.0.1:1/tool/plaud/list", "//tool/plaud/list", "/tool/plaud/list?x=1"]) {
      expect((await post(t.url, p, { token: tk })).status, p).toBe(404);
    }
    expect(calls).toHaveLength(0);
  });
  it("a body that is not JSON, or that is not an object, is 400; one over 1 MB is 413", async () => {
    const t = await start();
    const tk = token();
    t.grant(tk, ["plaud"]);
    expect((await post(t.url, "/tool/plaud/list", { token: tk, body: "{nope" })).status).toBe(400);
    expect((await post(t.url, "/tool/plaud/list", { token: tk, body: "[1]" })).status).toBe(400);
    expect((await post(t.url, "/tool/plaud/list", { token: tk, body: JSON.stringify({ a: "x".repeat(1_100_000) }) }).catch(() => ({ status: 413, text: "" }))).status).toBe(413);
    expect(calls).toHaveLength(0);
  });
  it("a tool that throws is a 500 with a fixed text: no token, no message of the error", async () => {
    calls.length = 0;
    tools = await startLocalTools({ call: async () => { throw new Error("secret detail tt1.LEAK"); } });
    const tk = token();
    tools.grant(tk, ["plaud"]);
    const r = await post(tools.url, "/tool/plaud/list", { token: tk });
    expect(r.status).toBe(500);
    expect(r.text).not.toMatch(/LEAK|secret/);
    expect(r.text).not.toContain(tk);
  });
  it("a tool that throws: the agent hears the fixed sentence of the failure's CLASS (by the error's class, code or name, never its text), the log has the class, the name and a scrubbed text marked sensitive-local", async () => {
    const cases: [string, () => Error, FailureClass][] = [
      ["its own class", () => new ToolFailure("write_refused", "secret-repo.git said no"), "write_refused"],
      ["a conflict", () => new ToolFailure("conflict", "x"), "conflict"],
      ["too large", () => new ToolFailure("too_large", "x"), "too_large"],
      ["not connected", () => new ToolFailure("not_connected", "x"), "not_connected"],
      ["a refused connection (code)", () => Object.assign(new Error("connect ECONNREFUSED 10.9.9.9:5432"), { code: "ECONNREFUSED" }), "vault_unreachable"],
      ["a fetch error with the code in its cause", () => Object.assign(new Error("fetch failed"), { cause: { code: "ENOTFOUND" } }), "vault_unreachable"],
      ["a permission error (code)", () => Object.assign(new Error("x"), { code: "EACCES" }), "write_refused"],
      ["a timeout (name)", () => Object.assign(new Error("x"), { name: "TimeoutError" }), "vault_unreachable"],
      ["any other error, even one whose text says 'not connected'", () => new Error("this agent has no connected account"), "internal"],
    ];
    for (const [what, make, cls] of cases) {
      const logged: string[] = [];
      const spy = vi.spyOn(console, "log").mockImplementation((...a) => void logged.push(a.join(" ")));
      try {
        tools = await startLocalTools({ call: async () => { throw make(); } });
        const tk = token();
        tools.grant(tk, ["plaud"]);
        const r = await post(tools.url, "/tool/plaud/list", { token: tk });
        expect(r.status, what).toBe(500);
        expect(r.text, what).toBe(`The tool failed. ${FAILURE_SENTENCE[cls]} Nothing was changed by this answer.`);
        expect(logged.join(NL), what).toContain(`worker: tool plaud list failed: class=${cls} name=`);
        expect(logged.join(NL), what).toContain("[sensitive-local]");
      } finally {
        spy.mockRestore();
        await tools?.close();
        tools = undefined;
      }
    }
  });
  it("each leak probe, through the whole path: nothing of it is in the reply or in the log", async () => {
    for (const [what, text, secret] of PROBES) {
      const logged: string[] = [];
      const spy = vi.spyOn(console, "log").mockImplementation((...a) => void logged.push(a.join(" ")));
      try {
        tools = await startLocalTools({ call: async () => { throw new Error(text); } });
        const tk = token();
        tools.grant(tk, ["plaud"]);
        const r = await post(tools.url, "/tool/plaud/list", { token: tk });
        expect(r.text + NL + logged.join(NL), what).not.toContain(secret);
      } finally {
        spy.mockRestore();
        await tools?.close();
        tools = undefined;
      }
    }
  });
  it("the same failure three times in a row stops the tool in that turn: the fourth call is answered without running it; another answer or a success starts the count again; another turn is not affected", async () => {
    let mode = "boom";
    let ran = 0;
    tools = await startLocalTools({ call: async () => (ran++, mode === "boom" ? { status: 502, text: "Nothing was filed. x" } : mode === "ok" ? { status: 200, text: "ok" } : { status: 502, text: "Nothing was filed. other" }) });
    const a = token({ turn: "wa" });
    const b = token({ turn: "wb", user: "UBEN" });
    tools.grant(a, ["plaud"]);
    tools.grant(b, ["plaud"]);
    const go = (tk: string, cmd = "list") => post(tools!.url, `/tool/plaud/${cmd}`, { token: tk });
    for (let i = 0; i < 3; i++) expect((await go(a)).text).toBe("Nothing was filed. x");
    expect(ran).toBe(3);
    const fourth = await go(a);
    expect(fourth.text).toMatch(/^Stopped: /);
    expect(ran).toBe(3); // not run
    expect((await go(a)).text).toMatch(/^Stopped: /);
    expect(ran).toBe(3);
    expect((await go(b)).text).toBe("Nothing was filed. x"); // the other turn's token has its own count
    expect(ran).toBe(4);
    expect((await go(a, "other")).text).toBe("Nothing was filed. x"); // a different tool is not stopped
    mode = "other";
    expect((await go(b)).text).toBe("Nothing was filed. other"); // another answer: b starts again
    mode = "boom";
    await go(b);
    await go(b); // two in a row
    mode = "ok";
    expect((await go(b)).text).toBe("ok");
    mode = "boom";
    await go(b);
    await go(b);
    expect((await go(b)).text).toBe("Nothing was filed. x"); // the success started the count again: this is the third, still run
    expect((await go(b)).text).toMatch(/^Stopped: /);
  });
  const elsewhere = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === "IPv4" && !i.internal)?.address;
  it.skipIf(!elsewhere)("is not reachable on any other address of this machine (it listens on 127.0.0.1 only)", async () => {
    const t = await start();
    const port = Number(new URL(t.url).port);
    const outcome = await new Promise<string>((ok) => {
      const s = net.connect({ host: elsewhere!, port, timeout: 3000 });
      s.on("connect", () => (s.destroy(), ok("connected")));
      s.on("error", (e) => ok((e as NodeJS.ErrnoException).code ?? "error"));
      s.on("timeout", () => (s.destroy(), ok("timeout")));
    });
    expect(outcome).toBe("ECONNREFUSED");
  });
  it("a call counts against its token's limit from the moment it starts, not when its body has been read", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    tools = await startLocalTools({ call: async () => (await gate, { status: 200, text: "ok" }), maxConcurrentPerToken: 2 });
    const tk = token();
    tools.grant(tk, ["plaud"]);
    const u = new URL(tools.url);
    const slow = () => {
      // headers sent, body promised and never finished: the call has started
      const r = http.request({ host: u.hostname, port: u.port, path: "/tool/plaud/list", method: "POST", headers: { authorization: `Bearer ${tk}`, "content-length": "100" }, agent: false });
      r.on("error", () => {});
      r.write("{");
      return r;
    };
    const held = [slow(), slow()];
    await new Promise((r) => setTimeout(r, 200));
    expect((await post(tools.url, "/tool/plaud/list", { token: tk })).status).toBe(429);
    for (const r of held) r.destroy();
    release();
  });
  it("a request whose Host is not the loopback address of this server is refused (a page in a browser, or a name that points here, cannot reach it)", async () => {
    const t = await start();
    const tk = token();
    t.grant(tk, ["plaud"]);
    const port = new URL(t.url).port;
    expect((await post(t.url, "/tool/plaud/list", { token: tk, headers: { host: "evil.example:" + port } })).status).toBe(403);
    expect((await post(t.url, "/tool/plaud/list", { token: tk, headers: { host: "127.0.0.1:1" } })).status).toBe(403);
    expect((await post(t.url, "/tool/plaud/list", { token: tk, headers: { host: "localhost:" + port } })).status).toBe(200);
    expect((await post(t.url, "/tool/plaud/list", { token: tk, headers: { host: "127.0.0.1:" + port } })).status).toBe(200);
    expect(calls).toHaveLength(2);
  });
  it("a body that comes too slowly is cut off, and no tool is called", async () => {
    calls.length = 0;
    tools = await startLocalTools({ call: async () => ({ status: 200, text: "ok" }), bodyTimeoutMs: 300 });
    const tk = token();
    tools.grant(tk, ["plaud"]);
    const u = new URL(tools.url);
    const outcome = await new Promise<string>((ok) => {
      const r = http.request({ host: u.hostname, port: u.port, path: "/tool/plaud/list", method: "POST", headers: { authorization: `Bearer ${tk}`, "content-length": "100" }, agent: false }, (res) => ok("status " + res.statusCode));
      r.on("error", () => ok("closed"));
      r.write("{");
      setTimeout(() => ok("still open after 2 s"), 2000);
    });
    expect(outcome).not.toBe("still open after 2 s");
    expect(calls).toHaveLength(0);
  });
  it("one token may have only a few calls at the same time (429 over that), and the others are not held up", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let running = 0;
    tools = await startLocalTools({ call: async () => { running++; await gate; return { status: 200, text: "ok" }; }, maxConcurrentPerToken: 2 });
    const a = token({ turn: "w1" });
    const b = token({ turn: "w2" });
    tools.grant(a, ["plaud"]);
    tools.grant(b, ["plaud"]);
    const first = [post(tools.url, "/tool/plaud/list", { token: a }), post(tools.url, "/tool/plaud/list", { token: a })];
    await new Promise((r) => setTimeout(r, 200));
    expect((await post(tools.url, "/tool/plaud/list", { token: a })).status).toBe(429);
    const other = post(tools.url, "/tool/plaud/list", { token: b }); // another turn is not counted against this one
    await new Promise((r) => setTimeout(r, 100));
    release();
    expect((await Promise.all([...first, other])).map((r) => r.status)).toEqual([200, 200, 200]);
    expect(running).toBe(3);
    // and when they are done, the token can call again
    expect((await post(tools.url, "/tool/plaud/list", { token: a })).status).toBe(200);
  });
  it("closing the server ends it at once, and the grants with it", async () => {
    const t = await start();
    const tk = token();
    t.grant(tk, ["plaud"]);
    const url = t.url;
    await t.close();
    tools = undefined;
    await expect(post(url, "/tool/plaud/list", { token: tk })).rejects.toThrow();
  });
  it("the server is on a random port that is not shared between two servers", async () => {
    const a = await start();
    const b = await startLocalTools({ call: async () => ({ status: 200, text: "" }) });
    try {
      expect(new URL(a.url).port).not.toBe(new URL(b.url).port);
    } finally {
      await b.close();
    }
    void (a.url as unknown as AddressInfo);
  });
});
