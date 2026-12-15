// Runs a `job` work item: one harness run (Claude Code, print mode, stream-json), no tools, in a
// temp workspace, as the turn user when TONOMAN_TURN_USERS is on. The model's answer comes back
// as text; checking it against the result schema is `jobresult.ts`.
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { TurnEvent, TurnRunner, TurnUsage } from "../../core/contracts";
import { Runner, McpServerUnavailable } from "../../harness/claudecode";
import { asUser, asTheUser, removeAsUser, type TurnUser } from "../../harness/launch";
import { harnessEnvFor, type Inference } from "./harnessenv";
import type { EventRecorder } from "./events";
import { VAULT_TMP_PREFIX } from "./vaultstore";
import { validateMcpServers, type McpHttpServer } from "../mcpservers";
import { pinMcpServers, type PinnedServers } from "./mcppin";

export interface JobPayload {
  /** The whole prompt: the agent's instructions, the request's, the input and the schema. */
  prompt: string;
  model?: string;
  timeoutSeconds?: number;
  gatewayToken?: string;
  /** MCP servers the app brings for this job, with their headers (runtime-api unseals them at the claim). They are written to a file for this run and nowhere else. */
  mcpServers?: McpHttpServer[];
  /** The runtime's own list of http hosts (never the job's): the claim adds it. */
  mcpAllowedHosts?: string[];
}

/** What the runner is made for. A job with servers is an agentic loop; a job with none is one turn. */
export interface RunnerOptions {
  mcpServers?: boolean;
}

export interface HarnessOutput {
  text: string;
  usage?: TurnUsage;
}

/** Why a harness run did not give an answer. `code` is one of the job error codes. */
export class HarnessFailure extends Error {
  constructor(readonly code: "timeout" | "model_error" | "harness_error" | "cancelled" | "mcp_server_unreachable", message: string) {
    super(message);
  }
}

export interface JobDeps {
  inference: Inference;
  apiUrl: string;
  /** The Linux user number the harness runs as. Unset: it runs as the worker's own user. */
  turnUserUid?: number;
  /** For tests: makes the runner. The default is Claude Code with the gateway settings. */
  /** For tests: resolves a host name (the default is the system's resolver). */
  lookup?: (host: string) => Promise<{ address: string }[]>;
  makeRunner?: (harnessEnv: Record<string, string>, o?: RunnerOptions) => TurnRunner;
}

/** Where the Claude login is, for `subscription`: under the worker's HOME, so a non-root worker can write it. */
const loginHome = (): string => process.env.CLAUDE_CONFIG_DIR || path.join(process.env.HOME || os.homedir(), ".claude");

/** Turns a job with MCP servers may take (each tool call is one). */
const MCP_JOB_TURNS = 25;

const defaultRunner = (inference: Inference) => (harnessEnv: Record<string, string>, o: RunnerOptions = {}): TurnRunner =>
  new Runner({
    local: true,
    backend: inference === "bedrock" ? "bedrock" : "subscription",
    harnessEnv,
    closedShell: true,
    maxTurns: o.mcpServers ? MCP_JOB_TURNS : 1,
    ...(inference === "subscription" ? { configHome: loginHome() } : {}),
  });

/** Makes the job's own folder. As the turn user when there is one, so the worker (root) never writes in the user's home. */
async function workspace(id: string, user?: TurnUser): Promise<{ dir: string; remove(): Promise<void> }> {
  if (user) {
    const dir = `${user.home}/tmp/job-${id}`;
    await asTheUser(user, 'mkdir -p -- "$1"', [dir]);
    return { dir, remove: async () => void (await removeAsUser(user, [dir]).catch(() => false)) };
  }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `tonoman-job-${id.slice(0, 8)}-`));
  return { dir, remove: () => fs.rm(dir, { recursive: true, force: true }) };
}

export async function runHarnessJob(deps: JobDeps, id: string, p: JobPayload, signal: AbortSignal, rec?: EventRecorder): Promise<HarnessOutput> {
  if (deps.inference !== "subscription" && !p.gatewayToken) throw new HarnessFailure("harness_error", "the work item has no gateway token");
  const env = harnessEnvFor({ inference: deps.inference, apiUrl: deps.apiUrl, gatewayToken: p.gatewayToken, model: p.model, oauthToken: process.env.CLAUDE_CODE_OAUTH_TOKEN });
  // A job that brings MCP servers: checked again here (the file holds credentials), and not with turn users: the worker would write the file into a folder
  // that is the user's, where a link could turn the write into an overwrite.
  let servers: McpHttpServer[] = [];
  if (p.mcpServers?.length) {
    if (deps.turnUserUid !== undefined) throw new HarnessFailure("harness_error", "a job with MCP servers does not run with turn users yet");
    const checked = validateMcpServers(p.mcpServers, { allowedHttpHosts: p.mcpAllowedHosts });
    if (!checked.ok) throw new HarnessFailure("harness_error", `the MCP servers of this job are not valid: ${checked.error}`);
    servers = checked.servers;
  }
  const runner = (deps.makeRunner ?? defaultRunner(deps.inference))(env, servers.length ? { mcpServers: true } : undefined);
  const user = deps.turnUserUid !== undefined ? await asUser(deps.turnUserUid) : undefined;
  const ws = await workspace(id, user);
  let pins: PinnedServers | undefined;

  const timeoutMs = Math.min(900, Math.max(1, p.timeoutSeconds ?? 300)) * 1000;
  const timer = AbortSignal.timeout(timeoutMs);
  const stop = AbortSignal.any([signal, timer]);
  try {
    let done: TurnEvent | undefined;
    rec?.emit("prompt", { text: p.prompt, model: p.model ?? null });
    // The configuration file of the servers: in this run's own folder (which only the worker's user can open), mode 600, never on a command line. It goes with the folder.
    let mcpFile: string | undefined;
    if (servers.length) {
      // Each name is resolved ONCE here (a name that does not resolve, or has a metadata or link-local address, ends the job now, before the file is written or the harness
      // started) and the harness is given a local proxy that connects to the address that was checked, so it cannot be moved by a second answer of DNS (cloud#429, #448).
      try {
        pins = await pinMcpServers(servers, deps.lookup);
      } catch (e) {
        if (e instanceof McpServerUnavailable) throw new HarnessFailure("mcp_server_unreachable", e.message);
        throw e;
      }
      mcpFile = path.join(ws.dir, "mcp.json");
      const config = { mcpServers: Object.fromEntries(pins.servers.map((s) => [s.name, { type: "http", url: s.url, headers: s.headers }])) };
      await fs.writeFile(mcpFile, JSON.stringify(config), { mode: 0o600, flag: "wx" });
    }
    const request = mcpFile
      ? { prompt: p.prompt, model: p.model, cwd: ws.dir, minimal: true, mcpOnly: true, mcpServerNames: servers.map((s) => s.name), mcpConfigFile: mcpFile }
      : { prompt: p.prompt, lean: true, minimal: true, model: p.model, cwd: ws.dir, ...(user ? { runAs: user } : {}) };
    for await (const ev of runner.run(request, stop)) {
      if (ev.kind === "text" && ev.text) rec?.text(ev.text);
      else if (ev.kind === "tool") rec?.emit("tool", { tool: ev.tool ?? "", text: ev.text ?? "" });
      if (ev.kind === "done") {
        done = ev;
        if (ev.usage) rec?.emit("usage", { ...ev.usage });
        rec?.emit("done", { text: ev.final ?? "", capped: ev.capped ?? false });
      } else if (ev.kind === "error") {
        rec?.emit("error", { message: ev.err?.message ?? "error" });
        if (signal.aborted) throw new HarnessFailure("cancelled", "the job was cancelled");
        if (timer.aborted) throw new HarnessFailure("timeout", `the job ran longer than ${timeoutMs / 1000} seconds`);
        // A server the job brought was not usable: the model was never asked. Names only (the message of the error has no address and no header).
        if (ev.err instanceof McpServerUnavailable) throw new HarnessFailure("mcp_server_unreachable", ev.err.message);
        throw new HarnessFailure("model_error", ev.err?.message ?? "the model returned an error");
      }
    }
    if (signal.aborted) throw new HarnessFailure("cancelled", "the job was cancelled");
    if (timer.aborted) throw new HarnessFailure("timeout", `the job ran longer than ${timeoutMs / 1000} seconds`);
    if (!done) throw new HarnessFailure("harness_error", "the harness ended with no result");
    return { text: done.final ?? "", usage: done.usage };
  } finally {
    await pins?.close();
    await ws.remove();
  }
}

/** Removes the folders of job runs and of vault refreshes that a worker left behind when it stopped in the middle of a run (a job's may hold an MCP file, a refresh's holds a vault's files). Returns how many it removed. */
export async function sweepJobDirs(root: string = os.tmpdir(), olderThanMs: number = 60 * 60_000): Promise<number> {
  let n = 0;
  for (const name of await fs.readdir(root).catch(() => [] as string[])) {
    if (!name.startsWith("tonoman-job-") && !name.startsWith(VAULT_TMP_PREFIX)) continue;
    const dir = path.join(root, name);
    const st = await fs.lstat(dir).catch(() => null); // a link is not a folder of ours: not followed, not removed
    if (st && st.isDirectory() && Date.now() - st.mtimeMs > olderThanMs) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
      n++;
    }
  }
  return n;
}
