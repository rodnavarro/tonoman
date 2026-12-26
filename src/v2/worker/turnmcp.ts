// The worker's side of the MCP servers of a turn (docs/v2/contract.md, "MCP servers of a turn"; runtime-api's side is api/turnmcp.ts).
//
// A turn claim may carry the operator's MCP servers for its agent. For that one turn the worker checks them again (the same rule as a job's), pins each name
// to the address it resolved (a local proxy, as for jobs: mcppin.ts), and writes their config file, mode 600, in a folder of its own. The harness gets the file
// (`--mcp-config`) and the servers' names; it never gets a header value on its command line, in its environment, in a trace or in a log. The folder and the proxy
// go when the turn ends. A server the rule refuses, or that does not resolve, fails the turn with a message that names the server (the turn code tells the person).
import { AsyncLocalStorage } from "node:async_hooks";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { TurnRequest } from "../../core/contracts";
import { callerHeaders, withoutCallerHeaders } from "../callerid";
import { validateMcpServers } from "../mcpservers";
import { pinMcpServers, type PinnedServers } from "./mcppin";

export interface TurnMcp {
  /** The config file of this turn's servers (mode 600). */
  file: string;
  names: string[];
  /** The agent's turns get only these servers: no tool of the harness's own, no `tonoman` command (the operator's `only`). */
  only?: boolean;
}

const store = new AsyncLocalStorage<TurnMcp>();

/** The MCP servers of the turn this code runs in, or undefined. */
export function currentTurnMcp(): TurnMcp | undefined {
  return store.getStore();
}

/** The folder prefix: the jobs' sweep (`sweepJobDirs`) removes one that a stopped worker left behind. */
export const TURN_MCP_DIR_PREFIX = "tonoman-job-turnmcp-";

/** Runs `fn` with the turn's MCP servers in place, when its claim has any. Throws (names only) when a server is refused or cannot be reached. */
export async function withTurnMcpServers<R>(
  p: { mcpServers?: unknown; mcpAllowedHosts?: unknown; mcpOnly?: unknown; mcpCallerIdentity?: unknown; messageChannel?: unknown; user?: unknown; channelRef?: unknown },
  fn: () => Promise<R>,
  o: { lookup?: (host: string) => Promise<{ address: string }[]>; tmpRoot?: string; log?: (line: string) => void } = {},
): Promise<R> {
  if (!Array.isArray(p.mcpServers) || !p.mcpServers.length) return fn();
  const allowed = Array.isArray(p.mcpAllowedHosts) ? p.mcpAllowedHosts.filter((h): h is string => typeof h === "string") : [];
  const checked = validateMcpServers(p.mcpServers, { allowedHttpHosts: allowed });
  if (!checked.ok) throw new Error(`the MCP servers of this agent are not allowed here: ${checked.error}`);
  let pins: PinnedServers | undefined;
  const dir = await fs.mkdtemp(path.join(o.tmpRoot ?? os.tmpdir(), TURN_MCP_DIR_PREFIX));
  try {
    const servers = await withCallerIdentity(checked.servers, p, o);
    pins = await pinMcpServers(servers, o.lookup);
    const file = path.join(dir, "mcp.json");
    const config = { mcpServers: Object.fromEntries(pins.servers.map((s) => [s.name, { type: "http", url: s.url, headers: s.headers }])) };
    await fs.writeFile(file, JSON.stringify(config), { mode: 0o600, flag: "wx" });
    return await store.run({ file, names: checked.servers.map((s) => s.name), ...(p.mcpOnly === true ? { only: true } : {}) }, fn);
  } finally {
    await pins?.close().catch(() => {});
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * The caller identity (Cloud #574): to each server that asked for it (`mcpCallerIdentity`, names only, set by runtime-api), this turn's headers. Every `X-Tonoman-Caller-*`
 * header that came in the claim is dropped first, for every server: the runtime's value wins and a server that did not opt in gets nothing. The headers are added after the
 * check of the servers (it limits the number of headers) and go only into the config file (mode 600). Never in a log: the log says `sent` or `none`.
 */
async function withCallerIdentity<S extends { name: string; headers: Record<string, string> }>(
  servers: S[],
  p: { mcpCallerIdentity?: unknown; messageChannel?: unknown; user?: unknown; channelRef?: unknown },
  o: { log?: (line: string) => void },
): Promise<S[]> {
  const asked = new Set(Array.isArray(p.mcpCallerIdentity) ? p.mcpCallerIdentity.filter((n): n is string => typeof n === "string") : []);
  const clean = servers.map((s) => ({ ...s, headers: withoutCallerHeaders(s.headers) }));
  if (!clean.some((s) => asked.has(s.name))) return clean;
  const ref = (p.channelRef && typeof p.channelRef === "object" ? p.channelRef : {}) as { tenantId?: unknown };
  const headers = callerHeaders({ channel: p.messageChannel, user: p.user, tenant: ref.tenantId });
  o.log?.(`caller identity: ${headers["X-Tonoman-Caller-Oid"] ? "sent" : "none"}`);
  return clean.map((s) => (asked.has(s.name) ? { ...s, headers: { ...s.headers, ...headers } } : s));
}

/** PURE-ISH: a run of the turn's agent, given the turn's MCP servers. A run with no tools (lean) or that brings its own (a job) is left alone. Turn users are
 *  refused, as for jobs: the worker would write the file into a folder that is the user's. */
export function withTurnMcpRequest<T extends Partial<TurnRequest>>(req: T, mcp: TurnMcp | undefined = currentTurnMcp()): T {
  if (!mcp || req.lean || req.mcpOnly) return req;
  if (req.runAs) throw new Error("the MCP servers of this agent cannot be given to a turn that runs as its own user");
  // `only`: the run is its servers alone, as a job that brings its own is (`--tools ""`, no `tonoman` command: cliRun gives none to an mcpOnly run), and it
  // stops with a message naming the server when one is not there, rather than answering with no tools.
  return { ...req, mcpConfigFile: mcp.file, mcpServerNames: [...mcp.names], ...(mcp.only ? { mcpOnly: true } : {}) };
}
