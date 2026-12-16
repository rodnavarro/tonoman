// #699: what a turn's run hands to the harness, through the worker's REAL run path (runClosure), not built by hand in a test. The path
// rebuilt the request field by field and dropped `mcpOnly`, so an MCP-only turn reached Claude Code as an ordinary one: no allow-list of its
// servers, and the bypass flag, which an organisation's managed policy switches off, so every tool of its servers was refused.
import { describe, it, expect, vi } from "vitest";
import { runClosure } from "./worker";
import { Runner } from "../harness/claudecode";
import type { TurnRequest } from "../core/contracts";
import type { AgentConfig } from "../config";

const flag = (argv: string[], f: string): string | undefined => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : undefined);

async function throughRunPath(req: Record<string, unknown>, cfg: Partial<AgentConfig> = {}): Promise<TurnRequest> {
  let seen: TurnRequest | undefined;
  const runner = { run: (r: TurnRequest) => ((seen = r), (async function* () {})()) };
  vi.spyOn(console, "log").mockImplementation(() => {});
  const run = runClosure(runner as never, { name: "a1", inference_mode: "shared", ...cfg } as AgentConfig);
  for await (const _ of run({ prompt: "p", ...req } as never)) void _;
  return seen!;
}

describe("a turn's request reaches the harness whole", () => {
  it("an MCP-only turn stays MCP-only through the run path, and its command names exactly its servers' tools, never the bypass", async () => {
    const req = await throughRunPath({ mcpOnly: true, mcpConfigFile: "/tmp/t/mcp.json", mcpServerNames: ["store"], minimal: true });
    expect(req.mcpOnly).toBe(true);
    expect(req.minimal).toBe(true);
    const argv = new Runner({ container: "c", closedShell: true }).podmanArgs(req);
    expect(argv).not.toContain("--dangerously-skip-permissions");
    expect(flag(argv, "--permission-mode")).toBe("default");
    expect(flag(argv, "--allowedTools")).toBe("mcp__store");
    expect(flag(argv, "--tools")).toBe("");
  });

  it("a lean run has no tools whatever its request carries", async () => {
    const req = await throughRunPath({ lean: true, mcpOnly: true, mcpConfigFile: "/tmp/t/mcp.json", mcpServerNames: ["store"], cli: { binDir: "/b", env: {} } });
    expect(req.mcpConfigFile).toBeUndefined();
    expect(req.mcpOnly).toBeUndefined();
    expect(req.cli).toBeUndefined();
  });

  it("the speaker is not passed on (it picks the login here), and the worker's own fields are set", async () => {
    const req = await throughRunPath({ user: "u1", webSearch: false, cwd: "/w" });
    expect((req as Record<string, unknown>).user).toBeUndefined();
    expect(req.webSearch).toBe(false);
    expect(req.cwd).toBe("/w");
    expect(req.shell).toBe("tonoman");
  });
});

describe("no run on the platform's worker leans on the bypass", () => {
  it("a closed-shell turn with no tonoman command names what it has (web search, its MCP servers) under normal permissions", async () => {
    const req = await throughRunPath({ mcpConfigFile: "/tmp/t/mcp.json", mcpServerNames: ["store"] });
    const argv = new Runner({ container: "c", closedShell: true }).podmanArgs(req);
    expect(argv).not.toContain("--dangerously-skip-permissions");
    expect(flag(argv, "--permission-mode")).toBe("default");
    expect(flag(argv, "--allowedTools")).toBe("WebSearch,mcp__store");
  });

  it("an agent the operator set to a full shell keeps the bypass; a self-hosted runner (no closed shell) keeps its own list", async () => {
    expect(new Runner({ container: "c", closedShell: true }).podmanArgs(await throughRunPath({}, { shell: "full" }))).toContain("--dangerously-skip-permissions");
    expect(new Runner({ container: "c" }).podmanArgs(await throughRunPath({}))).toContain("--dangerously-skip-permissions");
  });
});
