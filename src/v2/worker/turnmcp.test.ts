import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { currentTurnMcp, withTurnMcpRequest, withTurnMcpServers, TURN_MCP_DIR_PREFIX } from "./turnmcp";
import { runTurnItem, type TurnRuntime } from "./turns";
import type { PostedEvent } from "./events";
import { Runner, shellOf, turnMcpAllowed } from "../../harness/claudecode";
import { withHarnessEnv } from "../../harness/turnharnessenv";
import { cliRun } from "./turncli";
import type { TurnEvent, TurnRequest } from "../../core/contracts";

const SECRET = "s3cret-header-value-123";
const HOST = "tools.internal.test";
const servers = [{ name: "tools", url: `http://${HOST}:3000/mcp`, headers: { Authorization: `Bearer ${SECRET}` } }];
const lookup = async () => [{ address: "10.1.2.3" }];

let root: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "turnmcp-test-"));
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe("the MCP servers of a turn, in the worker", () => {
  it("runs a turn with no servers as before: no file, no folder", async () => {
    const seen = await withTurnMcpServers({}, async () => currentTurnMcp(), { tmpRoot: root });
    expect(seen).toBeUndefined();
    expect(await fs.readdir(root)).toEqual([]);
  });

  it("writes the config (mode 600) for this turn only, and removes it when the turn ends", async () => {
    let file = "";
    const seen = await withTurnMcpServers({ mcpServers: servers, mcpAllowedHosts: [HOST] }, async () => {
      const m = currentTurnMcp()!;
      file = m.file;
      const cfg = JSON.parse(await fs.readFile(m.file, "utf8"));
      expect(Object.keys(cfg.mcpServers)).toEqual(["tools"]);
      expect(cfg.mcpServers.tools.type).toBe("http");
      // The harness is given the pinned local proxy, never the server's own address; the header goes with it, in the file only.
      expect(cfg.mcpServers.tools.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//);
      expect(cfg.mcpServers.tools.headers.Authorization).toBe(`Bearer ${SECRET}`);
      if (process.platform !== "win32") expect((await fs.stat(m.file)).mode & 0o777).toBe(0o600);
      expect(path.basename(path.dirname(m.file))).toMatch(new RegExp(`^${TURN_MCP_DIR_PREFIX}`));
      return m.names;
    }, { lookup, tmpRoot: root });
    expect(seen).toEqual(["tools"]);
    await expect(fs.stat(file)).rejects.toThrow();
    expect(await fs.readdir(root)).toEqual([]);
  });

  it("refuses an http server whose host the operator did not allow, naming the server and never a header value", async () => {
    let err = "";
    await withTurnMcpServers({ mcpServers: servers }, async () => "ran", { lookup, tmpRoot: root }).catch((e: Error) => (err = e.message));
    expect(err).toMatch(/not allowed here: .*\(tools\).*https/);
    expect(err).not.toContain(SECRET);
  });

  it("refuses a server whose name resolves to a metadata address, and cleans up", async () => {
    let err = "";
    await withTurnMcpServers({ mcpServers: servers, mcpAllowedHosts: [HOST] }, async () => "ran", { lookup: async () => [{ address: "169.254.169.254" }], tmpRoot: root }).catch((e: Error) => (err = e.message));
    expect(err).toMatch(/tools/);
    expect(await fs.readdir(root)).toEqual([]);
  });
});

describe("a run of the turn's agent", () => {
  const mcp = { file: "/x/mcp.json", names: ["tools"] };

  it("gets the file and the names, never a header value", () => {
    const r = withTurnMcpRequest({ prompt: "hi" }, mcp);
    expect(r).toEqual({ prompt: "hi", mcpConfigFile: "/x/mcp.json", mcpServerNames: ["tools"] });
    expect(JSON.stringify(r)).not.toContain(SECRET);
  });

  it("is left alone with no servers, for a lean run and for a job's own servers", () => {
    const plain = { prompt: "hi" };
    expect(withTurnMcpRequest(plain, undefined)).toBe(plain);
    const lean = { prompt: "hi", lean: true };
    expect(withTurnMcpRequest(lean, mcp)).toBe(lean);
    const job = { prompt: "hi", mcpOnly: true, mcpConfigFile: "/job/mcp.json" };
    expect(withTurnMcpRequest(job, mcp)).toBe(job);
  });

  it("is refused for a turn user, as a job is (the worker would write into the user's folder)", () => {
    expect(() => withTurnMcpRequest({ prompt: "hi", runAs: { uid: 1001, home: "/home/u" } }, mcp)).toThrow(/runs as its own user/);
  });
});

describe("Claude Code's arguments", () => {
  const cli = { binDir: "/srv/tonoman/bin", env: { TONOMAN_BRAIN_URL: "http://127.0.0.1:9", TONOMAN_BRAIN_TOKEN: "t" } };
  const flag = (args: string[], f: string) => (args.indexOf(f) >= 0 ? args[args.indexOf(f) + 1] : undefined);

  it("an agent with turn servers: --mcp-config, and their tools allowed next to the tonoman shell", () => {
    const args = new Runner({ container: "c", disallowedTools: ["Bash"] }).podmanArgs({ prompt: "hi", cli, mcpConfigFile: "/x/mcp.json", mcpServerNames: ["tools"] } as never);
    expect(flag(args, "--mcp-config")).toBe("/x/mcp.json");
    expect(flag(args, "--allowedTools")!.split(",")).toEqual(["Bash(tonoman:*)", "WebSearch", "mcp__tools"]);
    expect(args).toContain("--strict-mcp-config");
    expect(args.join(" ")).not.toContain(SECRET);
  });

  it("an agent not in turnMcpServers: no MCP config and no extra allowed tool", () => {
    const args = new Runner({ container: "c", disallowedTools: ["Bash"] }).podmanArgs({ prompt: "hi", cli } as never);
    expect(args).not.toContain("--mcp-config");
    expect(flag(args, "--allowedTools")!.split(",")).toEqual(["Bash(tonoman:*)", "WebSearch"]);
    expect(turnMcpAllowed({ prompt: "hi" } as never)).toEqual([]);
  });

  it("no extra allowed tool for a lean run or a job, and none for a bad name", () => {
    expect(turnMcpAllowed({ prompt: "x", lean: true, mcpConfigFile: "/f", mcpServerNames: ["tools"] } as never)).toEqual([]);
    expect(turnMcpAllowed({ prompt: "x", mcpOnly: true, mcpConfigFile: "/f", mcpServerNames: ["tools"] } as never)).toEqual([]);
    expect(turnMcpAllowed({ prompt: "x", mcpConfigFile: "/f", mcpServerNames: ["a,b", "ok"] } as never)).toEqual(["mcp__ok"]);
  });
});

describe("a turn item with MCP servers (turns.ts)", () => {
  function setup(over: Partial<TurnRuntime> = {}) {
    const posted: PostedEvent[] = [];
    const notices: string[] = [];
    const rt: TurnRuntime = {
      admit: async () => ({ admitted: true }),
      runTurn: async () => {},
      postNotice: async (n) => void notices.push(n.text),
      ...over,
    };
    const ctx = { signal: new AbortController().signal, postEvents: async (b: PostedEvent[]) => void posted.push(...b) };
    return { rt, ctx, posted, notices };
  }
  const item = (payload: Record<string, unknown>) => ({
    id: "w1",
    kind: "turn",
    attempt: 1,
    lease_until: new Date(Date.now() + 60_000).toISOString(),
    payload: { agent: "agent-a", conversation: "C1", channel: "hub", user: "U1", text: "hi", sessionKey: "k", resume: false, ...payload },
  });

  it("the turn sees its servers while it runs; its events and trace hold no header value", async () => {
    let names: string[] | undefined;
    const { rt, ctx, posted } = setup({
      runTurn: async (_input, session) => {
        names = currentTurnMcp()?.names;
        session.rec.emit("tool", { tool: "mcp__tools__lookup", text: "{\"month\":\"2026-11\"}" });
        session.rec.text("The answer.");
        session.rec.emit("done", { text: "The answer.", capped: false });
      },
    });
    const r = await runTurnItem(rt, item({ mcpServers: servers, mcpAllowedHosts: [HOST] }) as never, ctx, { inference: "subscription", apiUrl: "http://api.test", mcp: { lookup, tmpRoot: root } });
    expect(r.state).toBe("done");
    expect(names).toEqual(["tools"]);
    expect(posted.length).toBeGreaterThan(0);
    expect(JSON.stringify(posted)).not.toContain(SECRET);
    expect(await fs.readdir(root)).toEqual([]);
  });

  it("caller identity (Cloud #574): a Teams turn's user and tenant reach the config file of the servers that asked, and nothing else holds them", async () => {
    const OID = "11111111-2222-4333-8444-555555555555";
    const TID = "99999999-8888-4777-8666-555555555555";
    let headers: Record<string, string> = {};
    const { rt, ctx, posted } = setup({
      runTurn: async (_input, session) => {
        const cfg = JSON.parse(await fs.readFile(currentTurnMcp()!.file, "utf8")) as { mcpServers: Record<string, { headers: Record<string, string> }> };
        headers = cfg.mcpServers.tools!.headers;
        session.rec.text("The answer.");
        session.rec.emit("done", { text: "The answer.", capped: false });
      },
    });
    const it1 = item({ mcpServers: servers, mcpAllowedHosts: [HOST], mcpCallerIdentity: ["tools"], messageChannel: "teams", channel: "teams", user: OID, channelRef: { tenantId: TID } });
    const r = await runTurnItem(rt, it1 as never, ctx, { inference: "subscription", apiUrl: "http://api.test", mcp: { lookup, tmpRoot: root } });
    expect(r.state).toBe("done");
    expect(headers).toMatchObject({ Authorization: `Bearer ${SECRET}`, "X-Tonoman-Caller-Oid": OID, "X-Tonoman-Caller-Tid": TID, "X-Tonoman-Caller-Channel": "teams" });
    expect(JSON.stringify(posted)).not.toContain(OID);
    expect(JSON.stringify(posted)).not.toContain(TID);
    expect(await fs.readdir(root)).toEqual([]);
  });

  it("a refused server fails the turn, and the person is told which server (never a header value)", async () => {
    let ran = false;
    const { rt, ctx, posted, notices } = setup({ runTurn: async () => void (ran = true) });
    const r = await runTurnItem(rt, item({ mcpServers: servers }) as never, ctx, { inference: "subscription", apiUrl: "http://api.test", mcp: { lookup, tmpRoot: root } });
    expect(ran).toBe(false);
    expect(r.state).toBe("failed");
    expect(notices.join("\n")).toMatch(/MCP servers of this agent are not allowed here.*tools/);
    expect(JSON.stringify(posted) + notices.join("\n") + JSON.stringify(r)).not.toContain(SECRET);
  });

  it("a turn of an agent with no servers runs as before", async () => {
    let mcp: unknown = "unset";
    const { rt, ctx } = setup({ runTurn: async () => void (mcp = currentTurnMcp()) });
    const r = await runTurnItem(rt, item({}) as never, ctx, { inference: "subscription", apiUrl: "http://api.test", mcp: { lookup, tmpRoot: root } });
    expect(r.state).toBe("done");
    expect(mcp).toBeUndefined();
  });
});

describe("only: the agent's turns get its servers and nothing else", () => {
  const TOKEN = "tt1.eyJ2IjoxfQ.c2lnbmF0dXJl";
  const API = "http://api.example.test:8080";
  const flag = (args: string[], f: string) => (args.indexOf(f) >= 0 ? args[args.indexOf(f) + 1] : undefined);

  it("a claim with mcpOnly: the turn's servers say only, and the run becomes mcpOnly", async () => {
    let seen: ReturnType<typeof currentTurnMcp>;
    await withTurnMcpServers({ mcpServers: servers, mcpAllowedHosts: [HOST], mcpOnly: true }, async () => {
      seen = currentTurnMcp();
    }, { lookup, tmpRoot: root });
    expect(seen!.only).toBe(true);
    expect(withTurnMcpRequest({ prompt: "hi" }, { file: "/x/mcp.json", names: ["tools"], only: true })).toEqual({ prompt: "hi", mcpConfigFile: "/x/mcp.json", mcpServerNames: ["tools"], mcpOnly: true });
  });

  it("a claim without it is unchanged: the servers next to the tonoman command, as before", async () => {
    let seen: ReturnType<typeof currentTurnMcp>;
    await withTurnMcpServers({ mcpServers: servers, mcpAllowedHosts: [HOST] }, async () => {
      seen = currentTurnMcp();
    }, { lookup, tmpRoot: root });
    expect(seen!.only).toBeUndefined();
    expect(withTurnMcpRequest({ prompt: "hi" }, { file: "/x/mcp.json", names: ["tools"] }).mcpOnly).toBeUndefined();
  });

  it("end to end with a turn token: no tonoman command, and Claude Code gets --tools \"\", the servers' file, an allow-list of exactly its servers' tools (normal permissions, no bypass, #699) and no deny list", async () => {
    const reqs: TurnRequest[] = [];
    const run = async function* (req: TurnRequest): AsyncGenerator<TurnEvent> {
      reqs.push(req);
      yield { kind: "done", final: "ok" } as TurnEvent;
    };
    let installed = 0;
    const install = async () => (installed++, "/srv/tools/bin");
    const req = withTurnMcpRequest({ prompt: "hi" } as TurnRequest, { file: "/x/mcp.json", names: ["tools"], only: true });
    await withHarnessEnv({ TONOMAN_API_URL: API, TONOMAN_TOKEN: TOKEN }, async () => {
      for await (const _ of cliRun(run, install)(req));
    });
    expect(reqs[0].cli).toBeUndefined();
    expect(installed).toBe(0);
    expect(shellOf(reqs[0], true)).toBe("none");

    const args = new Runner({ container: "c", closedShell: true, disallowedTools: ["Bash"] }).podmanArgs(reqs[0] as never);
    expect(flag(args, "--tools")).toBe("");
    expect(flag(args, "--mcp-config")).toBe("/x/mcp.json");
    expect(args).toContain("--strict-mcp-config");
    expect(flag(args, "--allowedTools")).toBe("mcp__tools");
    expect(flag(args, "--permission-mode")).toBe("default");
    expect(args).not.toContain("--dangerously-skip-permissions");
    expect(args).not.toContain("--disallowedTools");
    expect(args.join(" ")).not.toContain("tonoman:");
  });
});
