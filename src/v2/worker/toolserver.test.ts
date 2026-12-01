// The worker's loopback server for the tools of a turn (docs/v2/contract.md, "Tools of a turn": `tonoman plaud`, `calendar`, `meeting-recap`). The `tonoman` command of a v2 turn
// sends the turn token to it. The worker cannot check a turn token's signature (it has no key), so a token works only while a run that holds it has been granted here.
import { describe, it, expect, afterEach } from "vitest";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { startLocalTools, currentTurnToken, claimsOf, type LocalTools } from "./toolserver";

const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
const token = (c: Partial<{ agent: string; user: string; exp: number; turn: string }> = {}) =>
  `tt1.${b64({ v: 1, pool: "p1", agent: "g-ana", user: "UANA", turn: "w1", iat: 1, exp: Math.floor(Date.now() / 1000) + 600, ...c })}.c2ln`;

let tools: LocalTools | undefined;
afterEach(async () => {
  await tools?.close();
  tools = undefined;
});

const calls: { guid: string; speaker: string; group: string; command: string; body: Record<string, unknown>; seen: string | undefined }[] = [];
async function start() {
  calls.length = 0;
  tools = await startLocalTools({
    call: async (guid, speaker, group, command, body) => {
      calls.push({ guid, speaker, group, command, body, seen: currentTurnToken() });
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
    t.grant(tk, ["plaud", "calendar"]);
    const r = await post(t.url, "/tool/plaud/list", { token: tk, body: JSON.stringify({ login: "mine" }) });
    expect(r).toEqual({ status: 200, text: "ok plaud list" });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ guid: "g-ana", speaker: "UANA", group: "plaud", command: "list", body: { login: "mine" }, seen: tk }); // the tool's own code can read whose turn it is
    expect(await post(t.url, "/tool/calendar/boom", { token: tk })).toEqual({ status: 500, text: "it broke" });
    expect(currentTurnToken()).toBeUndefined(); // not outside a call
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
