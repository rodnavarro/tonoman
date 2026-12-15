// A turn that is MCP-only (a job that brings its own servers) must not run without them. Claude Code's first line (`system init`) says, for each server, `connected` or not,
// and which tools it listed. Without a connected server the model would answer with no tools and the answer would look right: the run is stopped and the failure names the server.
import { describe, it, expect, afterAll } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import type { TurnEvent } from "../core/contracts";
import { Runner, mcpServerProblems, McpServerUnavailable } from "./claudecode";

const init = (servers: { name: string; status: string }[], tools: string[] = []) => JSON.stringify({ type: "system", subtype: "init", model: "m", tools, mcp_servers: servers });

describe("mcpServerProblems with the servers the job brought (a server the harness does not report is a problem)", () => {
  it("a server that is expected and not in the list is missing; an empty list, or no list, is all of them missing", () => {
    expect(mcpServerProblems(init([{ name: "a", status: "connected" }], ["mcp__a__t"]), ["a", "b"])).toEqual([{ name: "b", why: "missing" }]);
    expect(mcpServerProblems(init([], []), ["a", "b"])).toEqual([{ name: "a", why: "missing" }, { name: "b", why: "missing" }]);
    expect(mcpServerProblems(JSON.stringify({ type: "system", subtype: "init", tools: ["Read"] }), ["a"])).toEqual([{ name: "a", why: "missing" }]);
    expect(mcpServerProblems(init([{ name: "a", status: "connected" }], ["mcp__a__t"]), ["a"])).toEqual([]);
  });
  it("a tool is counted for the server it belongs to, on the exact mcp__<name>__ boundary: the tools of a__b are not tools of a", () => {
    const two = [{ name: "a", status: "connected" }, { name: "a__b", status: "connected" }];
    expect(mcpServerProblems(init(two, ["mcp__a__b__x"]), ["a", "a__b"])).toEqual([{ name: "a", why: "no_tools" }]);
    expect(mcpServerProblems(init(two, ["mcp__a__b__x", "mcp__a__y"]), ["a", "a__b"])).toEqual([]);
    expect(mcpServerProblems(init([{ name: "a", status: "connected" }], ["mcp__ab__x", "mcp__a_x"]), ["a"])).toEqual([{ name: "a", why: "no_tools" }]);
  });
  it("without a list of expected servers it reads the init line as before", () => {
    expect(mcpServerProblems(init([], []))).toEqual([]);
  });
});

describe("mcpServerProblems: what the first line says about the servers", () => {
  it("is null for a line that is not the init line, and nothing for servers that are connected and listed tools", () => {
    expect(mcpServerProblems(JSON.stringify({ type: "assistant" }))).toBeNull();
    expect(mcpServerProblems("not json")).toBeNull();
    expect(mcpServerProblems(init([{ name: "crm", status: "connected" }], ["Read", "mcp__crm__lookup"]))).toEqual([]);
  });
  it("names a server that is not connected (failed, pending, needs-auth), and one that connected but listed no tools; never anything else of it", () => {
    for (const status of ["failed", "pending", "needs-auth", "disabled", ""]) {
      expect(mcpServerProblems(init([{ name: "crm", status }], [])), status).toEqual([{ name: "crm", why: "not_connected" }]);
    }
    expect(mcpServerProblems(init([{ name: "crm", status: "connected" }], ["mcp__other__x"]))).toEqual([{ name: "crm", why: "no_tools" }]);
    const mixed = init([{ name: "a", status: "connected" }, { name: "b", status: "failed" }, { name: "c-d", status: "connected" }], ["mcp__a__t"]);
    expect(mcpServerProblems(mixed)).toEqual([{ name: "b", why: "not_connected" }, { name: "c-d", why: "no_tools" }]);
  });
  it("an init line with no server list is not a problem it can see (a run with no servers)", () => {
    expect(mcpServerProblems(JSON.stringify({ type: "system", subtype: "init", tools: [] }))).toEqual([]);
  });
});

// A stand-in for the `claude` program: it prints the lines it is told to, and a result line only if it is let to go on.
const tmp = mkdtempSync(path.join(tmpdir(), "mcp-init-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const marker = path.join(tmp, "went-on");
const fake = path.join(tmp, "fake-claude.cjs");
writeFileSync(
  fake,
  `const fs=require("fs");
const lines=JSON.parse(process.env.FAKE_LINES);
if(process.env.FAKE_ENV_FILE) fs.writeFileSync(process.env.FAKE_ENV_FILE, JSON.stringify(process.env));
for(const l of lines.slice(0,1)) process.stdout.write(l+"\\n");
process.stdin.resume();
process.stdin.on("end",()=>{
  setTimeout(()=>{
    fs.writeFileSync(${JSON.stringify(marker)},"x");
    for(const l of lines.slice(1)) process.stdout.write(l+"\\n");
  },400);
});
setTimeout(()=>{},5000);`,
);
const result = JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "{\"a\":1}", num_turns: 2 });

async function run(initLine: string, mcpOnly = true, names: string[] = ["crm"]): Promise<TurnEvent[]> {
  process.env.FAKE_LINES = JSON.stringify([initLine, result]);
  const r = new Runner({ local: true, bin: process.execPath, binArgs: [fake], cwd: tmp });
  const evs: TurnEvent[] = [];
  for await (const e of r.run({ prompt: "p", cwd: tmp, ...(mcpOnly ? { mcpOnly: true, mcpServerNames: names, mcpConfigFile: path.join(tmp, "m.json") } : { lean: true }) } as never)) evs.push(e);
  return evs;
}

// (Windows has one variable for both spellings, and which spelling the child sees is not fixed.)
const noProxy = (e: Record<string, string>) => e.NO_PROXY ?? e.no_proxy;
describe("an MCP-only run and the worker's own HTTP proxy", () => {
  it("the harness is told not to use the worker's proxy for the loopback (where the pinned servers are), keeping what NO_PROXY held; an ordinary run is left as it was", async () => {
    const envFile = path.join(tmp, "env.json");
    const saved = { p: process.env.HTTPS_PROXY, n: process.env.NO_PROXY, l: process.env.no_proxy };
    process.env.HTTPS_PROXY = "http://proxy:3128";
    delete process.env.no_proxy; // (on Windows this is the same variable as NO_PROXY: so it is deleted first)
    process.env.NO_PROXY = "corp.local";
    process.env.FAKE_ENV_FILE = envFile;
    try {
      await run(init([{ name: "crm", status: "connected" }], ["mcp__crm__lookup"]));
      const mcp = JSON.parse(readFileSync(envFile, "utf8"));
      expect(noProxy(mcp)).toBe("corp.local,127.0.0.1,localhost");
      expect(mcp.HTTPS_PROXY).toBe("http://proxy:3128"); // the proxy itself stays for everything else
      rmSync(envFile);
      await run(init([]), false);
      const plain = JSON.parse(readFileSync(envFile, "utf8"));
      expect(noProxy(plain)).toBe("corp.local");
    } finally {
      delete process.env.FAKE_ENV_FILE;
      delete process.env.no_proxy;
      delete process.env.NO_PROXY;
      for (const [k, v] of [["HTTPS_PROXY", saved.p], ["NO_PROXY", saved.n], ["no_proxy", saved.l]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});

describe("an MCP-only run", () => {
  it("a server that cannot be reached ends the run at once with an error that names it; the model is never asked", async () => {
    rmSync(marker, { force: true });
    const evs = await run(init([{ name: "crm", status: "failed" }]));
    expect(evs.map((e) => e.kind)).toEqual(["error"]);
    const err = evs[0].err as McpServerUnavailable;
    expect(err).toBeInstanceOf(McpServerUnavailable);
    expect(err.problems).toEqual([{ name: "crm", why: "not_connected" }]);
    expect(err.message).not.toContain("example");
    expect(err.message).toContain("crm");
    await new Promise((r) => setTimeout(r, 700));
    expect(existsSync(marker)).toBe(false); // the program was stopped before it went on
  });
  it("servers that are connected and list tools: the run goes on and ends with its answer", async () => {
    const evs = await run(init([{ name: "crm", status: "connected" }], ["mcp__crm__lookup"]));
    expect(evs.map((e) => e.kind)).toEqual(["done"]);
    expect(evs[0].final).toBe('{"a":1}');
  });
  it("a server that connected but lists no tools also stops the run: the job brought it for its tools", async () => {
    const evs = await run(init([{ name: "crm", status: "connected" }], ["Read"]));
    expect(evs.map((e) => e.kind)).toEqual(["error"]);
    expect((evs[0].err as McpServerUnavailable).problems).toEqual([{ name: "crm", why: "no_tools" }]);
  });
  it("a harness that does not report the server at all (an empty list) stops the run: the job brought it, so it must be there", async () => {
    for (const line of [init([], ["Read"]), JSON.stringify({ type: "system", subtype: "init", tools: [] })]) {
      const evs = await run(line);
      expect(evs.map((e) => e.kind)).toEqual(["error"]);
      expect((evs[0].err as McpServerUnavailable).problems).toEqual([{ name: "crm", why: "missing" }]);
      expect(evs[0].err!.message).toContain('"crm"');
    }
  });
  it("a run that is not MCP-only is not checked (an ordinary turn does not fail for a server of the account)", async () => {
    const evs = await run(init([{ name: "x", status: "failed" }]), false);
    expect(evs.map((e) => e.kind)).toEqual(["done"]);
  });
});
