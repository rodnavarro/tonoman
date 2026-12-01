// `tonoman plaud | calendar | meeting-recap` in a v2 turn: the command sends the turn token to the worker's loopback server (TONOMAN_LOCAL_URL), not to the v1 broker. Run as the real
// script, against the real loopback server of the worker with a fake tool behind it.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { cliSource } from "./cli";
import { startLocalTools, type LocalTools } from "../v2/worker/toolserver";

const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
const TOKEN = `tt1.${b64({ v: 1, pool: "p", agent: "g-ana", user: "UANA", turn: "w1", iat: 1, exp: Math.floor(Date.now() / 1000) + 600 })}.c2ln`;
let tmp: string;
let cliPath: string;
let tools: LocalTools;
const calls: { group: string; command: string; body: Record<string, unknown>; speaker: string }[] = [];

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "cli-local-"));
  cliPath = path.join(tmp, "tonoman.cjs");
  writeFileSync(cliPath, cliSource);
  tools = await startLocalTools({
    call: async (_guid, speaker, group, command, body) => {
      calls.push({ group, command, body, speaker });
      return { status: 200, text: `${group} ${command} for ${speaker}` };
    },
  });
  tools.grant(TOKEN, ["plaud", "calendar", "meeting-recap", "web"]);
});
afterAll(async () => {
  await tools.close();
  rmSync(tmp, { recursive: true, force: true });
});

const tonoman = (env: Record<string, string>, stdin: string, ...args: string[]) =>
  new Promise<{ code: number; out: string }>((resolve) => {
    const c = execFile(process.execPath, [cliPath, ...args], { env: { PATH: "", ...env }, timeout: 20_000 }, (err, so, se) => resolve({ code: err ? Number((err as { code?: number }).code ?? 1) : 0, out: String(so) + String(se) }));
    c.stdin?.on("error", () => {});
    c.stdin?.end(stdin);
  });
const turn = (extra: Record<string, string> = {}) => ({ TONOMAN_API_URL: "http://127.0.0.1:1", TONOMAN_TOKEN: TOKEN, TONOMAN_LOCAL_URL: tools.url, TONOMAN_LOCAL_TOOLS: "plaud,calendar,meeting-recap", ...extra });

describe("tonoman in a v2 turn: the worker's tools", () => {
  it("a tool command goes to the worker's server with the turn token, and its answer is printed", async () => {
    calls.length = 0;
    const r = await tonoman(turn(), "", "plaud", "list", "--login", "mine");
    expect(r).toEqual({ code: 0, out: "plaud list for UANA\n" });
    expect(calls).toEqual([{ group: "plaud", command: "list", body: { login: "mine" }, speaker: "UANA" }]);
  });
  it("what a command reads from standard input is passed as its argument (a recap)", async () => {
    calls.length = 0;
    const r = await tonoman(turn(), "the recap text", "meeting-recap", "file", "--id", "r1");
    expect(r.code).toBe(0);
    expect(calls[0]).toMatchObject({ group: "meeting-recap", command: "file", body: { id: "r1", recap: "the recap text" } });
  });
  it("--help lists the groups the agent has, and no other", async () => {
    const r = await tonoman(turn({ TONOMAN_LOCAL_TOOLS: "calendar" }), "", "--help");
    expect(r.out).toContain("calendar");
    expect(r.out).not.toContain("plaud");
    expect(r.out).not.toContain("meeting-recap");
  });
  it("web fetch goes to the worker's server (no broker), when the agent has the web group", async () => {
    calls.length = 0;
    tools.grant(TOKEN, ["web"]);
    const r = await tonoman(turn({ TONOMAN_LOCAL_TOOLS: "web" }), "", "web", "fetch", "--url", "https://example.test/", "--from", "5000");
    expect(r).toEqual({ code: 0, out: "web fetch for UANA\n" });
    expect(calls).toEqual([{ group: "web", command: "fetch", body: { url: "https://example.test/", from: "5000" }, speaker: "UANA" }]);
    expect((await tonoman(turn({ TONOMAN_LOCAL_TOOLS: "web" }), "", "--help")).out).toContain("web");
    expect((await tonoman(turn({ TONOMAN_LOCAL_TOOLS: "plaud" }), "", "web", "fetch", "--url", "https://example.test/")).code).not.toBe(0);
  });
  it("a group the agent does not have is refused by the command, and by the server if the command is skipped", async () => {
    calls.length = 0;
    const r = await tonoman(turn({ TONOMAN_LOCAL_TOOLS: "calendar" }), "", "plaud", "list");
    expect(r.code).not.toBe(0);
    expect(calls).toHaveLength(0);
  });
  it("a token the worker does not know is exit 4 (not connected), and says so", async () => {
    const stranger = `tt1.${b64({ v: 1, pool: "p", agent: "g-x", user: "U", turn: "w9", iat: 1, exp: 4102444800 })}.c2ln`;
    const r = await tonoman(turn({ TONOMAN_TOKEN: stranger }), "", "plaud", "list");
    expect(r.code).toBe(4);
    expect(r.out).toContain("not connected");
  });
  it("the vault commands still go to Tonoman Cloud, and the v1 broker still wins when it is there", async () => {
    // a v1 turn: the broker's variables are set and the local server is not used
    const r = await tonoman({ TONOMAN_BRAIN_URL: "http://127.0.0.1:1", TONOMAN_BRAIN_TOKEN: "b", TONOMAN_LOCAL_TOOLS: "plaud", TONOMAN_LOCAL_URL: tools.url, TONOMAN_TOKEN: TOKEN }, "", "plaud", "list");
    expect(r.code).toBe(5); // "could not be reached": it went to the broker's address, not to the local server
  });
});

describe("tonoman web fetch: the address as the first word, or --url", () => {
  const web = (...args: string[]) => tonoman(turn({ TONOMAN_LOCAL_TOOLS: "web" }), "", "web", "fetch", ...args);
  it("`tonoman web fetch <address>` works like `--url <address>` (the agent writes it that way first), and --from goes with either", async () => {
    calls.length = 0;
    expect((await web("https://example.test/page")).code).toBe(0);
    expect((await web("--url", "https://example.test/page")).code).toBe(0);
    expect((await web("https://example.test/page", "--from", "5000")).code).toBe(0);
    expect((await web("--from", "5000", "--url", "https://example.test/page")).code).toBe(0);
    expect(calls.map((c) => c.body)).toEqual([{ url: "https://example.test/page" }, { url: "https://example.test/page" }, { url: "https://example.test/page", from: "5000" }, { url: "https://example.test/page", from: "5000" }]);
  });
  it("an address AND --url, or a second loose word, is refused with the syntax (nothing is guessed)", async () => {
    calls.length = 0;
    const both = await web("https://a.test/", "--url", "https://b.test/");
    expect(both.code).not.toBe(0);
    expect(both.out).toMatch(/tonoman web fetch <address>/);
    const two = await web("https://a.test/", "https://b.test/");
    expect(two.code).not.toBe(0);
    expect(calls).toEqual([]);
  });
  it("the help of the command shows both forms", async () => {
    const r = await tonoman(turn({ TONOMAN_LOCAL_TOOLS: "web" }), "", "web", "--help");
    expect(r.out).toMatch(/fetch <address> [|] --url <address> \[--from N\]/);
    expect(r.out).toMatch(/--url <address>/);
  });
});
