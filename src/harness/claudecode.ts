// The Claude Code turn-runner (A2): the only harness-specific code in the gateway.
// It runs one headless turn via
//
//   podman exec -i -e IS_SANDBOX=1 <agent> claude -p --output-format stream-json \
//     --include-partial-messages --verbose --setting-sources user \
//     --dangerously-skip-permissions --append-system-prompt-file <identity>
//
// with the assembled prompt on stdin and NO --resume (memory is substrate-owned,
// A3) and NOT --bare (bare ignores the OAuth credential, A2). It parses the NDJSON
// stdout into normalized TurnEvent values, reading by LINE (readline) so a JSON
// object split across stdout chunks is never mis-parsed.

import { knownZone } from "../core/timezone";
import { spawn } from "node:child_process";
import { AsyncLocalStorage } from "node:async_hooks";
import { accessSync, constants as fsConstants, promises as fsp } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import type { TurnEvent, TurnRequest, TurnRunner } from "../core/contracts";
import type { Spec, RunnerParams, EphemeralParams } from "../harness";
import { registerClaudeHook } from "../telemetry";
import { FILE_DENY_RULES, runOnly, scrubEnv, withCli, withLoopbackNoProxy, writeMcpConfig } from "./turnenv";
import { currentHarnessEnv, dropAwsCredentials, usesGateway } from "./turnharnessenv";
import { commandFor, ownGroup, runBegan, stopAll } from "./launch";

/** Lets a caller watch the raw stdout lines of the runs it starts (the v2 worker records them as a trace).
 *  Set with `lineTap.run(fn, () => ...)`. It only observes. When it is not set, nothing happens. */
export const lineTap = new AsyncLocalStorage<(line: string) => void>();

/** Gives a line to the tap. A tap that throws must never break the read loop of a harness run, so its error stops here. */
export function observeLine(tap: ((line: string) => void) | undefined, line: string): void {
  try {
    tap?.(line);
  } catch {
    /* the tap only observes */
  }
}

/** The harness key used in agent config. */
export const KIND = "claude-code";

/** The Tonoman-owned, per-runtime sandbox image (A11) — minimal + non-privileged,
 * built from images/claudecode/ in the repo. Container ops are brokered to the host
 * (A13 Profile 1), so this never needs nested/privileged podman. Fully qualified with
 * the `localhost/` registry so podman resolves the locally-built image without a
 * short-name prompt or a registry lookup; published images swap the registry prefix. */
export const IMAGE = "localhost/tonoman/claudecode:latest";

// Where Claude Code keeps its state inside the sandbox; the per-agent config
// volume is bind-mounted here so the OAuth credential store persists (A11).
/** Where every agent's Claude credential directory lives.
 *
 *  `/root/.claude` in the pod, which is where the config volume is mounted. Overridable because the
 *  worker is not always in that pod: running it on a workstation to iterate (architecture.md §11)
 *  needs somewhere writable that is not the machine's own Claude login — mixing those would have a
 *  developer's personal subscription answering as a customer's agent. */
export const CONFIG_HOME = defaultConfigHome();

/** PURE (the environment, the user and the write check are given in): the default config home.
 *  `CLAUDE_CONFIG_ROOT` when set. Else, for a process that is NOT root (the v2 worker, uid 1000), `$HOME/.claude` when HOME can be
 *  written: Claude Code keeps its session files in the config home, and a folder under `/root` that the process cannot write means
 *  no session is ever saved, so every follow-up turn fails its `--resume` and the agent forgets the conversation. Else `/root/.claude`.
 *  As root nothing changes: v1's config volume is `/root/.claude`, whatever HOME says. */
export function defaultConfigHome(
  env: NodeJS.ProcessEnv = process.env,
  uid: number | undefined = process.getuid?.(),
  writable: (dir: string) => boolean = (dir) => {
    try {
      accessSync(dir, fsConstants.W_OK);
      return true;
    } catch {
      return false;
    }
  },
): string {
  if (env.CLAUDE_CONFIG_ROOT) return env.CLAUDE_CONFIG_ROOT;
  if (uid !== 0 && uid !== undefined && env.HOME && writable(env.HOME)) return `${env.HOME.replace(/\/+$/, "")}/.claude`;
  return "/root/.claude";
}

/** One agent's Claude credential directory, under the shared config volume.
 *
 *  A subscription belongs to a PERSON, and one worker pod runs every agent a deployment has. With
 *  a single CLAUDE_CONFIG_DIR they all shared one login: the second person to sign in replaced the
 *  first, and every agent then answered — and billed — on whoever had authenticated most recently.
 *  Priya's assistant must run on Priya's subscription and Rod's on Rod's, and where that is true
 *  is here.
 *
 *  The name is sanitised because it arrives over the wire on the login endpoints. Anything that is
 *  not a plain name would let a caller choose a path, and this path is where credentials live. */
export function configHomeFor(
  agent: string | undefined,
  user?: string,
  root: string = CONFIG_HOME,
): string {
  // No agent named at all: a self-hosted roster with one login, which should not grow a directory
  // level for a distinction it does not have.
  if (!agent) return root;
  const safe = agent.replace(/[^A-Za-z0-9_-]/g, "");
  // A name that was GIVEN but sanitises away is not the same thing as no name. Falling back to the
  // shared home there would hand the pool's credential to whatever nonsense was supplied — so it
  // gets a directory of its own that is nobody's and works for nothing.
  const agentHome = `${root}/agents/${safe || "_invalid"}`;
  // No user: the agent's ONE shared login — every agent today, and the default. A user names a
  // PER-PERSON login under that agent, so each teammate answers on their own subscription. Same
  // sanitisation and same "given-but-empty gets its own nowhere dir" rule, because the user id
  // also arrives over the wire (a Slack user id on the connect endpoints and in a turn).
  if (!user) return agentHome;
  const safeUser = user.replace(/[^A-Za-z0-9_-]/g, "");
  return `${agentHome}/users/${safeUser || "_invalid"}`;
}

/** Make a per-person login share its AGENT's conversation history.
 *
 *  Claude Code keeps a session's transcript under `<CLAUDE_CONFIG_DIR>/projects`, so with per-person
 *  logins each person's turns resumed only the sessions THEY had started. A thread two people talk
 *  in has one session id, and whoever did not start it failed to resume — the worker then started a
 *  fresh session and the agent forgot the thread, back and forth between them. The conversation is
 *  the agent's; only the subscription paying for a turn is the person's.
 *
 *  So a person's `projects` is a symlink to the agent's. A person who already has transcripts has
 *  them moved in first; anything whose name is already taken at the agent level is kept aside as
 *  `projects.unshared-<time>`, never deleted. Idempotent and cheap: one lstat once shared.
 *  A home that is not `<agent>/users/<user>` is left alone. */
export async function shareConversationHistory(userHome: string): Promise<void> {
  if (path.basename(path.dirname(userHome)) !== "users") return;
  const agentProjects = path.join(path.dirname(path.dirname(userHome)), "projects");
  const userProjects = path.join(userHome, "projects");
  const st = await fsp.lstat(userProjects).catch(() => undefined);
  if (st?.isSymbolicLink()) return;
  await fsp.mkdir(agentProjects, { recursive: true });
  if (st?.isDirectory()) {
    await moveMissing(userProjects, agentProjects);
    const left = await fsp.readdir(userProjects);
    if (left.length) await fsp.rename(userProjects, `${userProjects}.unshared-${Date.now()}`);
    else await fsp.rmdir(userProjects);
  }
  await fsp.mkdir(userHome, { recursive: true });
  // Relative on Linux (the pod), so the link holds wherever the volume is mounted. Windows cannot
  // create a directory symlink without privileges, so it gets a junction, which must be absolute.
  const link =
    process.platform === "win32"
      ? fsp.symlink(agentProjects, userProjects, "junction")
      : fsp.symlink(path.join("..", "..", "projects"), userProjects, "dir");
  await link.catch((e: NodeJS.ErrnoException) => {
    // Two turns for the same person can race here; the other one already made it.
    if (e.code !== "EEXIST") throw e;
  });
}

/** Move every entry of `from` into `to` that `to` does not already have, merging directories. */
async function moveMissing(from: string, to: string): Promise<void> {
  for (const name of await fsp.readdir(from)) {
    const src = path.join(from, name);
    const dst = path.join(to, name);
    const there = await fsp.lstat(dst).catch(() => undefined);
    if (!there) {
      await fsp.rename(src, dst);
      continue;
    }
    const here = await fsp.lstat(src);
    if (here.isDirectory() && there.isDirectory()) {
      await moveMissing(src, dst);
      if ((await fsp.readdir(src)).length === 0) await fsp.rmdir(src);
    }
  }
}

/** Where the per-agent identity dir (AGENTS.md/persona) bind-mounts READ-ONLY; the
 * turn-runner injects it via --append-system-prompt-file <identity>/AGENTS.md (A2). */
export const IDENTITY_HOME = "/root/agent";

/** The system prompt of a minimal run (a job). One fixed text: nothing of a job, a path or a date, so every job shares it. The request itself (the agent's instructions, the input, the schema) is the user message. */
export const MINIMAL_SYSTEM_PROMPT =
  "You complete one request and then stop. Use only the tools you are given, if any. Follow the instructions in the request exactly, and give the answer in exactly the form the request asks for.";

/** A server that an MCP-only run needs and cannot use. Names only: never an address or a header. */
export interface McpProblem {
  name: string;
  /** not_connected: it did not connect. no_tools: it connected and listed no tool. missing: the harness did not report it at all. refused_address / unresolved: the worker's own check of the name, before the run. */
  why: "not_connected" | "no_tools" | "missing" | "refused_address" | "unresolved";
}

const WHY: Record<McpProblem["why"], string> = {
  not_connected: "could not be reached",
  no_tools: "connected but listed no tools",
  missing: "was not reported by the harness",
  refused_address: "is at an address that is refused",
  unresolved: "has a name that could not be resolved",
};

/** The failure of an MCP-only run whose servers are not all usable. The run was stopped before the model was asked. */
export class McpServerUnavailable extends Error {
  constructor(readonly problems: McpProblem[]) {
    super(problems.map((p) => `the MCP server "${p.name}" ${WHY[p.why]}`).join("; "));
  }
}

/** PURE: what Claude Code's `system init` line says about its MCP servers. Null for any other line. [] when every server is usable.
 *  `expected` is the names of the servers the job brought: each must be in the list, so a harness that does not report one at all does not look fine.
 *  A tool of a server is named `mcp__<server>__<tool>`; a name may hold `__` itself, so a tool belongs to the LONGEST listed server name it starts with
 *  (the tools of `a__b` are not tools of `a`). */
export function mcpServerProblems(line: string, expected?: string[]): McpProblem[] | null {
  let l: { type?: string; subtype?: string; tools?: unknown; mcp_servers?: unknown };
  try {
    l = JSON.parse(line);
  } catch {
    return null;
  }
  if (!l || l.type !== "system" || l.subtype !== "init") return null;
  const listed = (Array.isArray(l.mcp_servers) ? (l.mcp_servers as { name?: unknown; status?: unknown }[]) : []).filter((s): s is { name: string; status?: unknown } => !!s && typeof s.name === "string");
  const names = [...new Set([...listed.map((s) => s.name), ...(expected ?? [])])];
  const owner = (tool: string): string | undefined => names.filter((n) => tool.startsWith(`mcp__${n}__`)).sort((x, y) => y.length - x.length)[0];
  const withTools = new Set((Array.isArray(l.tools) ? l.tools : []).filter((t): t is string => typeof t === "string").map(owner));
  const out: McpProblem[] = [];
  for (const name of expected ?? []) if (!listed.some((s) => s.name === name)) out.push({ name, why: "missing" });
  for (const s of listed) {
    if (s.status !== "connected") out.push({ name: s.name, why: "not_connected" });
    else if (!withTools.has(s.name)) out.push({ name: s.name, why: "no_tools" });
  }
  return out;
}

export interface RunnerOptions {
  container?: string; // required for the podman-exec transport; omitted in local-exec mode
  model?: string;
  bin?: string; // claude binary; default "claude"
  binArgs?: string[]; // arguments before Claude's own, for a bin that is an interpreter (tests run a stand-in script)
  podman?: string; // podman binary; default "podman"
  maxTurns?: number; // cap the internal agentic tool-loop (--max-turns); <=0/undefined = uncapped
  // Claude-Code-SPECIFIC tool names to drop from the turn (--disallowedTools), e.g.
  // ["Task","NotebookEdit","TodoWrite"] — removes their schemas from the context floor for an agent
  // that never uses them. These names are Claude Code's own; a Codex/OpenCode backend would have its
  // OWN tool taxonomy + its own knob, so this deliberately lives on the claude-code harness, not in
  // the harness-neutral roster. (`--allowedTools` is NOT used: it keeps schemas and ADDS guidance.)
  disallowedTools?: string[];
  /** Where THIS runner's Claude credential lives. Defaults to the shared home, which is right for
   *  a self-hosted roster with one login; a multi-tenant pool passes one per agent. */
  configHome?: string;
  extraArgs?: string[]; // MUST NOT include --bare or --resume
  settingSources?: string;
  /** Let the account's own MCP configuration through — claude.ai connectors included.
   *
   *  Off by default and it should stay off for anything serving a tenant: those connectors belong
   *  to the account holding the credential, not to the customer. Present so a single-tenant or
   *  developer deployment can opt back in deliberately rather than by forgetting. */
  allowAmbientMcp?: boolean; // default "user" (discovers the preset skill, A2)
  // Ephemeral mode (gw-command-btw): instead of `podman exec <container>`, run a throwaway
  // `podman run --rm --volumes-from <caller>` sandbox from the harness image and tear it
  // down after the turn. Inherits the caller's mounts (shared credential, identity, skills).
  ephemeral?: { volumesFrom: string; image: string; env?: Record<string, string> };
  // Local-exec mode (k8s split): spawn `claude` as a DIRECT child in this same process's
  // container — no `podman exec`, no cross-container transport. The pod is the isolation
  // boundary. Used by the agent runtime server (src/agent/server.ts); the gateway reaches it
  // over HTTP (src/harness/httpRunner.ts), never by exec. `container` is not required here.
  local?: boolean;
  /** Tonoman Cloud's floor: the shell is closed unless the turn says `shell: "full"` (see RunnerParams). */
  closedShell?: boolean;
  // Auth backend for THIS turn (backend-*): "bedrock" runs on AWS Bedrock (sets
  // CLAUDE_CODE_USE_BEDROCK; region/model come from the pod env), "subscription" runs on the
  // Claude OAuth credential (bedrock flags cleared). Only meaningful for local-exec (the pod
  // carries both credential sets); undefined leaves the process env's backend as-is.
  backend?: BackendMode;
  /** Settings every run of this runner is given by name, on top of the backend's own: for example the
   *  address of an inference gateway. They reach the harness even when it runs as its own user. They
   *  must not hold a cloud credential. Unset changes nothing (v1). */
  harnessEnv?: Record<string, string>;
}

/** The brain auth backend for a turn (backend-*): the Claude subscription (OAuth) or AWS Bedrock. */
export type BackendMode = "subscription" | "bedrock";

/** Build the child env for a local-exec turn given the desired auth backend (backend-bedrock-turn /
 * backend-subscription-turn). Pure + testable (run() spawns; this doesn't). Always sets IS_SANDBOX +
 * CLAUDE_CONFIG_DIR and drops ANTHROPIC_API_KEY (it must never outrank OAuth, A2). Then:
 *  - "bedrock": set CLAUDE_CODE_USE_BEDROCK=1 — AWS_REGION + ANTHROPIC_MODEL + the SigV4 keys come
 *    from the pod env (helm), which are already in `base`.
 *  - "subscription": clear CLAUDE_CODE_USE_BEDROCK / CLAUDE_CODE_USE_MANTLE / ANTHROPIC_MODEL so the
 *    OAuth credential resolves and no Bedrock model id leaks onto the subscription path.
 *  - undefined: leave whatever backend the pod env declares (back-compat). */
export function localEnv(
  base: NodeJS.ProcessEnv,
  backend?: BackendMode,
  configHome: string = CONFIG_HOME,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, IS_SANDBOX: "1", CLAUDE_CONFIG_DIR: configHome };
  delete env.ANTHROPIC_API_KEY;
  if (backend === "bedrock") {
    env.CLAUDE_CODE_USE_BEDROCK = "1";
  } else if (backend === "subscription") {
    delete env.CLAUDE_CODE_USE_BEDROCK;
    delete env.CLAUDE_CODE_USE_MANTLE;
    delete env.ANTHROPIC_MODEL;
  }
  return env;
}

/** PURE: this turn's shell runs `tonoman` and nothing else — it has `tonoman`, and its agent is not
 *  set to a full shell. A lean turn has no tools, so no shell to speak of. */
/** PURE: the tools of the MCP servers the operator gave this turn (`mcp__<server>`, every tool of that server and no other). None for a lean run or a job. */
export function turnMcpAllowed(req: TurnRequest): string[] {
  if (req.lean || req.mcpOnly || !req.mcpConfigFile) return [];
  return (req.mcpServerNames ?? []).filter((n) => /^[A-Za-z0-9_-]{1,40}$/.test(n)).map((n) => `mcp__${n}`);
}

/** PURE: the tools an MCP-ONLY run may call: every tool of each of its own servers (`mcp__<server>`), and nothing else. */
export function mcpOnlyAllowed(req: TurnRequest): string[] {
  if (!req.mcpOnly || req.lean) return [];
  return (req.mcpServerNames ?? []).filter((n) => /^[A-Za-z0-9_-]{1,40}$/.test(n)).map((n) => `mcp__${n}`);
}

/** PURE: the permission flags of a run. A `tonoman` turn and an MCP-ONLY run name what they may call, with permissions ON (headless, anything else is
 *  refused, never asked). An MCP-only run must not lean on `--dangerously-skip-permissions`: an organisation's managed settings can switch that mode off
 *  (`permissions.disableBypassPermissionsMode`), and Claude then asks for every tool of its servers, which a headless run refuses, so none of them works. */
export function permissionArgs(req: TurnRequest, closedShell?: boolean): string[] {
  if (tonomanOnly(req)) return ["--permission-mode", "default", "--allowedTools", ["Bash(tonoman:*)", ...(req.webSearch === false ? [] : ["WebSearch"]), ...turnMcpAllowed(req)].join(",")];
  // An MCP-only run never runs with the bypass: with its servers it names their tools; with none left (none given, or every name refused) it fails
  // closed, under normal permissions with nothing allowed (and `--tools ""` below), so it has no tool at all.
  if (req.mcpOnly && !req.lean) {
    const mcp = mcpOnlyAllowed(req);
    return mcp.length ? ["--permission-mode", "default", "--allowedTools", mcp.join(",")] : ["--permission-mode", "default"];
  }
  // A run with no tool at all: nothing to allow, and no bypass to lean on.
  if (req.lean) return ["--permission-mode", "default"];
  // On a worker that closes the shell (the platform's own), no run leans on the bypass either: an organisation can switch that mode off for every
  // login of its members (#699). The run names what it HAS, under normal permissions: web search unless it is off, the tools of its MCP servers
  // (the turn's and the registry's). Only an agent the operator set to a full shell keeps the bypass, and a self-hosted runner keeps its own list.
  if (closedShell && req.shell !== "full") {
    const names = [...turnMcpAllowed(req), ...(req.mcpServers ?? []).map((s) => s.name).filter((n) => /^[A-Za-z0-9_-]{1,40}$/.test(n)).map((n) => `mcp__${n}`)];
    const allow = [...(req.webSearch === false ? [] : ["WebSearch"]), ...new Set(names)];
    return ["--permission-mode", "default", ...(allow.length ? ["--allowedTools", allow.join(",")] : [])];
  }
  return ["--dangerously-skip-permissions"];
}

function tonomanOnly(req: TurnRequest): boolean {
  return !req.lean && !!req.cli && req.shell !== "full";
}

/** PURE: which shell a turn got: `tonoman` (it has the CLI), `full`, `closed` (a runner with a closed shell and no CLI for this turn: Bash is shut), `own list` (a self-hosted runner: its own
 *  list decides), or `none` (a run with no tools). Said once at the start of each run, so a turn that answers "I have no shell" can be explained from the log. */
export function shellOf(req: TurnRequest, closedShell: boolean | undefined): "tonoman" | "full" | "closed" | "own list" | "none" {
  if (req.lean || req.mcpOnly) return "none";
  if (tonomanOnly(req)) return "tonoman";
  if (req.shell === "full") return "full";
  return closedShell ? "closed" : "own list";
}

export class Runner implements TurnRunner {
  // The model is mutable so `/model` can switch it (gw-command-model). podmanArgs reads
  // it per turn, so a change takes effect on the NEXT turn — a turn already spawned keeps
  // the model its argv was built with.
  private model?: string;
  constructor(private readonly o: RunnerOptions) {
    // Local-exec needs no container (the pod IS the sandbox); every other mode does.
    if (!o.local && !o.container) throw new Error("claudecode: empty container");
    this.model = o.model;
  }

  /** Current model flag (undefined = harness/account default). */
  getModel(): string | undefined {
    return this.model;
  }
  /** Set the model used from the next turn on (gw-command-model). */
  setModel(model: string | undefined): void {
    this.model = model;
  }

  /** The transport-neutral `claude` flags for one turn — everything AFTER the `claude`
   * binary, identical whether we reach claude via `podman exec` or spawn it locally. This is
   * the wire-neutral core of a turn (the argv tail the runtime server receives). Separated so
   * the contract (right flags, never --bare/--resume) is testable without podman. */
  private claudeTail(req: TurnRequest): string[] {
    // The sandbox IS the security boundary, so --dangerously-skip-permissions
    // (headless -p has no one to approve tool calls; an allow-list silently denies
    // a skill's own sub-tools). IS_SANDBOX=1 (set by the transport) is required for that as root.
    const args = [
      "-p",
      "--output-format",
      "stream-json",
      "--include-partial-messages",
      "--verbose",
      "--setting-sources",
      req.minimal ? "" : this.o.settingSources ?? "user",
      // With `tonoman` the shell is on, and Claude Code itself refuses every command but `tonoman`
      // before it runs — compound commands and substitutions included (CLI-ONLY-THIS-COMMAND). That
      // needs permissions ON: headless, anything not allowed is refused, never asked. A turn that
      // lost `tonoman` has no shell at all (below); only an agent set to a full shell runs unasked.
      ...permissionArgs(req, this.o.closedShell),
      // NO MCP SERVER THIS AGENT WAS NOT EXPLICITLY GIVEN.
      //
      // `--setting-sources user` reads the account's own configuration, and on a claude.ai
      // subscription that includes its CONNECTORS — Google Calendar, Gmail, Microsoft 365. They
      // arrive as tools, so an agent serving a customer silently gains tools bound to whichever
      // account holds its credential. That is one person's account answering on another's behalf,
      // which is the single thing this platform exists to make impossible.
      //
      // It also made capability nondeterministic: the same agent reported 22 tools on one turn and
      // 33 on the next, so what it could do changed between messages for reasons nothing recorded.
      //
      // And it produced a confidently wrong answer. Asked about calendars, the agent said Google
      // Calendar "needs to be authorized via claude.ai connector settings" — true of the connector
      // it could see, and nothing to do with the three Google calendars the TENANT had connected.
      //
      // `--strict-mcp-config` with no `--mcp-config` means none. A tenant that genuinely needs an
      // MCP server gets it passed here, from the registry, per agent — which is the only way it can
      // belong to the tenant rather than to whoever logged in.
      ...(this.o.allowAmbientMcp ? [] : ["--strict-mcp-config"]),
    ];
    // A LEAN turn (Skill `infer`) has NO tools: `--tools ""` offers none, whatever the CLI adds
    // next. It was a hand-kept denylist, and the CLI grew tools the list did not name — with a
    // one-turn cap, a single stray `ToolSearch` call spent the turn and the recap came back empty,
    // six times on one meeting. Connectors are already out (strict-mcp).
    if (req.lean) {
      args.push("--tools", "");
    } else if (req.mcpOnly) {
      // A job that brings its own MCP servers: those are its tools, and the CLI has none of its own (`--tools ""`). The servers come from the file
      // (`--mcp-config` below) and no other (`--strict-mcp-config` above); the values it holds are never on this command line.
      args.push("--tools", "");
    } else {
      // Drop tools this agent never uses, so their schemas leave the context floor (claude-code-only),
      // and ALWAYS keep the file tools out of brains, credentials and other people's histories —
      // added on top of the configurable list, so no environment setting can take them away.
      // The shell: open to `tonoman` alone, open in full for an agent set so, and otherwise shut —
      // whatever the configurable list says (CLI-CLOSED-WHATEVER-FAILS).
      // A self-hosted runner (no `closedShell`) keeps what its own list says.
      const shellOpen = tonomanOnly(req) || req.shell === "full";
      const listed = this.o.disallowedTools ?? [];
      const deny = this.o.closedShell
        ? [...(shellOpen ? [] : ["Bash"]), ...listed.filter((t) => t !== "Bash"), ...FILE_DENY_RULES]
        : [...listed.filter((t) => !(shellOpen && t === "Bash")), ...FILE_DENY_RULES];
      // Web search only for an agent granted it (TOOL-WEB-SEARCH).
      if (req.webSearch === false && !deny.includes("WebSearch")) deny.push("WebSearch");
      args.push("--disallowedTools", deny.join(","));
    }
    // The turn's MCP servers (the brain tool), from a file in its own folder. `--strict-mcp-config`
    // above still keeps every server the account happens to have out.
    if (!req.lean && req.mcpConfigFile) args.push("--mcp-config", req.mcpConfigFile);
    // A minimal run (a job): Claude Code's own long prompt is replaced by this short fixed one, and no skill list, no session file. Fixed for every job, so a provider's prompt cache can reuse it.
    if (req.minimal) args.push("--system-prompt", MINIMAL_SYSTEM_PROMPT, "--disable-slash-commands", "--no-session-persistence");
    if (req.systemPromptFile) args.push("--append-system-prompt-file", req.systemPromptFile);
    // Per-TURN model first, then the process-wide knob. The knob is right for a single-agent
    // gateway and wrong for a worker serving many conversations at once.
    const model = req.model ?? this.model;
    if (model) args.push("--model", model);
    // Cap the internal agentic tool-loop so one open-ended turn (e.g. a research rabbit hole)
    // can't loop unbounded and drain the account's usage window. Hitting the cap exits with an
    // error result (subtype "error_max_turns") — parseLine treats that as DONE so the partial
    // answer still lands rather than surfacing as a failure.
    // A lean inference turn is ONE turn — a completion, not an agentic loop.
    const maxTurns = req.lean ? 1 : this.o.maxTurns ?? 0;
    if (maxTurns > 0) args.push("--max-turns", String(maxTurns));
    // Session mode (opt-in, session-persist agents): resume the harness's OWN session so the
    // conversation history is cached across turns instead of re-sent on stdin every turn — only
    // the new message rides in req.prompt. First turn CREATES it (--session-id); later turns
    // RESUME it (--resume). Without a sessionId this stays substrate-owned (window on stdin, A3).
    if (req.sessionId) args.push(req.sessionNew ? "--session-id" : "--resume", req.sessionId);
    if (this.o.extraArgs) args.push(...this.o.extraArgs);
    return args;
  }

  /** Builds the full `podman exec …` (or ephemeral `podman run …`) argv for one turn.
   * ANTHROPIC_API_KEY must stay unset (A2): the image/run never set it. We do NOT pass
   * -e ANTHROPIC_API_KEY= (an empty value can read as "set" and outrank OAuth). */
  podmanArgs(req: TurnRequest): string[] {
    const bin = this.o.bin ?? "claude";
    const e = this.o.ephemeral;
    let base: string[];
    if (e) {
      // Ephemeral sidecar (gw-command-btw): a throwaway container from the harness image,
      // inheriting the caller's mounts (shared credential + identity + skills) via
      // --volumes-from, removed on exit (--rm). The harness env is set so config resolves
      // to the shared volume (e.g. CLAUDE_CONFIG_DIR) — without it claude warns it can't
      // find its config at the default path (spike finding).
      base = ["run", "--rm", "-i", "-e", "IS_SANDBOX=1"];
      for (const [k, v] of Object.entries(e.env ?? {})) base.push("-e", `${k}=${v}`);
      base.push("--volumes-from", e.volumesFrom, e.image, bin);
    } else {
      base = ["exec", "-i", "-e", "IS_SANDBOX=1", this.o.container!, bin]; // guaranteed non-empty by ctor (non-local)
    }
    return [...base, ...this.claudeTail(req)];
  }

  /** Local-exec argv (k8s split): the transport-neutral claude flags with NO podman prefix
   * and NO container — `claude` is spawned as a direct child in this same container, the pod
   * being the isolation boundary. `run()` sets IS_SANDBOX=1 + CLAUDE_CONFIG_DIR in the child
   * env (what podman `-e` did) and drops ANTHROPIC_API_KEY. Testable without spawning. */
  localArgs(req: TurnRequest): string[] {
    return this.claudeTail(req);
  }

  /** One turn. However the caller stops listening — to the end, on an error it was handed, or by
   *  simply walking away — the program does not outlive it (TURNUSER-DIES-WITH-THE-TURN): a caller
   *  that abandons the stream takes its cancel signal with it, and nothing else would stop the program. */
  async *run(req: TurnRequest, signal?: AbortSignal): AsyncIterable<TurnEvent> {
    let born: { child: { pid?: number; exitCode: number | null; signalCode: NodeJS.Signals | null; kill(s?: NodeJS.Signals): boolean }; grouped: boolean } | undefined;
    try {
      yield* this.running(req, signal, (child, grouped) => void (born = { child, grouped }));
    } finally {
      if (born && born.child.exitCode === null && born.child.signalCode === null) stopAll(born.child, born.grouped);
    }
  }

  private async *running(req: TurnRequest, signal: AbortSignal | undefined, born: (child: import("node:child_process").ChildProcess, grouped: boolean) => void): AsyncIterable<TurnEvent> {
    const bin = this.o.bin ?? "claude";
    // Local-exec (k8s): spawn `claude` directly, setting the sandbox env the podman `-e` flags
    // used to inject. Explicitly drop ANTHROPIC_API_KEY so it can never outrank the OAuth cred.
    // Otherwise: `podman exec` (or ephemeral `podman run`) into the agent container.
    let child;
    // Reserved before it starts and released exactly once — on a start that failed as on an exit —
    // so a user's last run ending is always noticed (TURNUSER-DIES-WITH-THE-TURN).
    let release: () => void = () => {};
    // Whether this run reaches its model through the platform's gateway (it then has no Claude login's account windows).
    const viaGateway = usesGateway({ ...(this.o.harnessEnv ?? {}), ...(currentHarnessEnv() ?? {}) });
    if (this.o.local) {
      // Backend-aware env (backend-*): bedrock sets CLAUDE_CODE_USE_BEDROCK, subscription clears it.
      // `req.configHome` overrides the runner's per-agent default for THIS turn only — set when the
      // agent runs inference per person, so the speaker's own login answers. Unset (every agent
      // today) keeps the one shared per-agent login.
      // The worker's secrets never reach a turn (AWS stays for a Bedrock backend, which needs it).
      const base = localEnv(
        scrubEnv(process.env, (k) => this.o.backend === "bedrock" && k.startsWith("AWS_")),
        this.o.backend,
        req.configHome ?? this.o.configHome ?? CONFIG_HOME,
      );
      // The runner's own settings, then the turn's (the v2 worker gives a gateway token per work item; v1 gives none).
      const given = { ...(this.o.harnessEnv ?? {}), ...(currentHarnessEnv() ?? {}) };
      const env = { ...(req.cli && !req.lean ? withCli(base, req.cli) : base), ...given };
      // The agent's day, not the machine's: Claude Code tells the model today's date from TZ (UTC on the platform's machines).
      if (knownZone(req.timezone)) env.TZ = req.timezone;
      // The servers of a job are reached through the worker's own proxy on the loopback (cloud#448): never through an HTTP proxy that the worker's environment has.
      if (req.mcpOnly || req.mcpServerNames?.length) Object.assign(env, withLoopbackNoProxy(env));
      // Through the gateway the harness holds no cloud credential, whatever the worker's environment has now: the gateway signs.
      if (usesGateway(given)) dropAwsCredentials(env);
      // History is no longer shared between people (D-THREAD-HISTORY): each person's login keeps
      // its own sessions, so `shareConversationHistory` is not called for a per-person turn.
      let turnReq = req;
      // Its configuration would be written by the worker, as root, into a folder that is the turn
      // user's by now — where a link could turn that write into an overwrite of anything. Tonoman
      // Cloud gives Claude `tonoman` as a command, not as an MCP server, so this is never needed there.
      if (req.runAs && !req.lean && req.mcpServers?.length) throw new Error("an MCP server cannot be given to a Claude turn that runs as its own user");
      if (!req.lean && req.mcpServers?.length) {
        const mcpConfigFile = await writeMcpConfig(req.cwd ?? path.join(os.tmpdir(), `tonoman-mcp-${process.pid}`), req.mcpServers);
        turnReq = { ...req, mcpConfigFile };
      }
      // As the turn's own Linux user when it has one (TURNUSER-NOTHING-AS-ROOT), never as the worker;
      // and what this run is given — its login's folder, the turn's own `tonoman` credential — is
      // handed over by name, not picked out of the worker's environment (TURNUSER-ONLY-WHAT-IT-NEEDS).
      // It goes to its folder itself, AFTER it has become the user: the worker does not go there first.
      const start = commandFor(req.runAs, bin, [...(this.o.binArgs ?? []), ...this.localArgs(turnReq)], env, { ...runOnly(env), ...given, ...(req.cli && !req.lean ? req.cli.env : {}) }, req.cwd);
      const shell = shellOf(req, this.o.closedShell);
      console.error(`turn: shell ${shell}${shell === "closed" && !req.cli ? " (this turn has no tonoman CLI)" : ""}`);
      const hold = await runBegan(req.runAs);
      release = hold.release;
      try {
        child = spawn(start.cmd, start.args, { windowsHide: true, env: start.env, ...(req.cwd && !req.runAs ? { cwd: req.cwd } : {}), ...ownGroup(req.runAs) });
      } catch (e) {
        release();
        throw e;
      }
      // A program that never started emits `error` and no `exit`.
      child.once("error", release);
      hold.started(child.pid);
    } else {
      const podman = this.o.podman ?? "podman";
      child = spawn(podman, this.podmanArgs(req), { windowsHide: true });
    }

    // Trace: surface the FULL claude execution (tool calls, results, tokens) to the runtime's
    // stdout/stderr so a run isn't a black box. Concise decode is ON by default; TONOMAN_TRACE=raw
    // adds verbatim stream-json + per-token deltas (⚠ dumps full tool payloads / customer data).
    const trace = resolveTraceMode();
    const label = this.o.container || "local";

    let stderr = "";
    child.stderr.on("data", (b: Buffer) => {
      const s = b.toString("utf8");
      stderr += s; // kept for the "no result" error message below
      if (trace !== "off") process.stderr.write(`[${label}:stderr] ${s}`);
    });

    // Everything the turn started stops with it (TURNUSER-DIES-WITH-THE-TURN), not only the program.
    const grouped = !!ownGroup(req.runAs).detached;
    const onAbort = () => stopAll(child, grouped);
    // On `exit`, not `close`: something the program left running can hold its pipes open for ever.
    // What it left behind is stopped as its user, by descent — not by root signalling a group number
    // that, now the program has ended, may already be somebody else's.
    child.once("exit", release);
    born(child, grouped);
    // Asked to stop before it had even started.
    if (signal?.aborted) onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });

    // Wait for process exit alongside reading stdout.
    const closed = new Promise<{ code: number | null; err?: Error }>((resolve) => {
      child.on("error", (err) => resolve({ code: null, err }));
      child.on("close", (code) => resolve({ code }));
    });

    // Feed the prompt and close stdin.
    child.stdin.write(req.prompt);
    child.stdin.end();

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });

    let sawResult = false;
    let parseErr: Error | undefined;
    let runModel: string | null = null;
    try {
      const tap = lineTap.getStore();
      for await (const line of rl) {
        observeLine(tap, line);
        // A run that is only its MCP servers (a job that brought them) without one of them would answer with no tools, and the answer would look right. Stop it here.
        if (req.mcpOnly) {
          const bad = mcpServerProblems(line, req.mcpServerNames);
          if (bad?.length) {
            sawResult = true;
            stopAll(child, grouped);
            yield { kind: "error", err: new McpServerUnavailable(bad) };
            break;
          }
        }
        if (trace !== "off") for (const t of decodeTrace(line, trace)) console.error(`gateway: [${label}] ${t}`);
        runModel = initModelOf(line) ?? runModel;
        let ev = parseLine(line.trim());
        if (!ev) continue;
        // The usage names the model this run started with, and says when it went through the gateway (#699: the footer and the record).
        if (ev.kind === "done" && ev.usage) ev = { ...ev, usage: usageOfRun(ev.usage, { model: runModel, modelUsage: modelUsageOf(line), gateway: viaGateway }) };
        // Cap hit: stream a plain "paused" note (a normal text delta, so it lands in the reply on
        // every channel) BEFORE the done — so a truncated turn reads as a graceful pause, not a
        // silent stop or a failure.
        if (ev.kind === "done" && ev.capped) {
          const n = this.o.maxTurns ?? 0;
          yield { kind: "text", text: `\n\n_⏸ Paused at my ${n}-step working limit — reply “continue” to keep going._` };
        }
        if (ev.kind === "done" || ev.kind === "error") sawResult = true;
        yield ev;
      }
    } catch (e) {
      parseErr = e as Error;
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }

    const { code, err } = await closed;
    if (!sawResult) {
      // No terminal result line: surface a single error so the router never hangs.
      const msg = stderr.trim();
      if (parseErr) yield { kind: "error", err: new Error(`claudecode: stream parse: ${parseErr.message}`) };
      else if (err) yield { kind: "error", err: new Error(`claudecode: ${err.message}`) };
      else if (code !== 0) yield { kind: "error", err: new Error(`claudecode: exit ${code}: ${msg}`) };
      else yield { kind: "error", err: new Error("claudecode: turn produced no result") };
    }
  }
}

// --- NDJSON stream-json parsing (A2) ---------------------------------------

interface RawIteration {
  input_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}
interface RawUsage {
  input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  output_tokens?: number;
  /** per-internal-call usage; the peak gives true context occupancy (the top-level fields
   * SUM across calls, so they over-count the window). */
  iterations?: RawIteration[];
}

interface RawLine {
  type?: string; // "system" | "stream_event" | "assistant" | "user" | "result"
  subtype?: string;
  event?: unknown; // present when type == "stream_event"
  message?: { content?: Array<{ type?: string; name?: string; input?: Record<string, unknown> }> }; // "assistant"/"user"
  result?: string; // final assistant text when type == "result"
  is_error?: boolean;
  usage?: RawUsage; // present on the result line (gw-command-statusline)
  total_cost_usd?: number;
  num_turns?: number; // agentic iterations the turn took (result line) — statusline iteration count
  /** per-model usage, keyed by model name (e.g. "claude-opus-4-8[1m]"); each carries the
   * real contextWindow — so context % uses the actual window, not a hardcoded 200k. */
  modelUsage?: Record<string, { inputTokens?: number; cacheReadInputTokens?: number; cacheCreationInputTokens?: number; contextWindow?: number }>;
}

interface RawEvent {
  type?: string; // "content_block_start" | "content_block_delta" | ...
  delta?: { type?: string; text?: string };
  content_block?: { type?: string; name?: string };
}

// --- Trace: full-execution visibility to stdout/stderr (not a black box) --------
// Concise decode is ON by default (a few lines per turn); TONOMAN_TRACE=raw also emits the
// verbatim stream-json + per-token deltas + stray non-JSON lines. ⚠ raw dumps full tool
// payloads (customer names, invoice amounts, the system prompt) to the gateway log.

export type TraceMode = "off" | "on" | "raw";

/** Resolve the trace mode from env. Default "on" so a run is never a black box. */
export function resolveTraceMode(env: string | undefined = process.env.TONOMAN_TRACE): TraceMode {
  const v = (env ?? "").toLowerCase().trim();
  if (v === "off" || v === "0" || v === "false" || v === "none") return "off";
  if (v === "raw" || v === "2" || v === "verbose") return "raw";
  return "on";
}

/** One-line, whitespace-collapsed preview with a hard cap (limits PII in the log). */
function preview(s: string, n = 200): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > n ? one.slice(0, n) + "…" : one;
}

/** Decode one raw claude stream-json line into human-readable trace line(s). Pure + testable.
 * Returns [] for lines that carry nothing traceworthy in the given mode. */
export function decodeTrace(line: string, mode: "on" | "raw"): string[] {
  const out: string[] = [];
  const raw = line.trim();
  if (!raw) return out;
  let rl: RawLine & { model?: string; tools?: unknown[]; message?: { content?: unknown[] } };
  try {
    rl = JSON.parse(raw);
  } catch {
    // Stray non-JSON output — often the actual error text when something breaks. Surface in raw.
    if (mode === "raw") out.push(`· ${preview(raw, 500)}`);
    return out;
  }
  switch (rl.type) {
    case "system":
      if (rl.subtype === "init")
        out.push(`init model=${rl.model ?? "?"} tools=${Array.isArray(rl.tools) ? rl.tools.length : "?"}`);
      break;
    case "assistant":
      for (const b of (rl.message?.content ?? []) as Array<Record<string, unknown>>) {
        if (b.type === "tool_use") out.push(`→ tool_use ${String(b.name)}(${preview(JSON.stringify(b.input ?? {}))})`);
        else if (b.type === "text" && typeof b.text === "string" && b.text.trim()) out.push(`  ${preview(b.text)}`);
      }
      break;
    case "user":
      for (const b of (rl.message?.content ?? []) as Array<Record<string, unknown>>) {
        if (b.type === "tool_result") {
          const c = Array.isArray(b.content)
            ? (b.content as Array<Record<string, unknown>>).map((x) => (typeof x.text === "string" ? x.text : "")).join(" ")
            : String(b.content ?? "");
          out.push(`← tool_result${b.is_error ? " ERR" : ""} ${preview(c)}`);
        }
      }
      break;
    case "result": {
      const u = rl.usage ?? {};
      const tok = (u.input_tokens ?? 0) + (u.output_tokens ?? 0);
      const cost = rl.total_cost_usd != null ? ` $${rl.total_cost_usd.toFixed(4)}` : "";
      out.push(`✓ result ${rl.is_error ? "ERROR " : ""}${tok}tok${cost} ${preview(rl.result ?? "")}`);
      break;
    }
    // "stream_event" per-token deltas are intentionally skipped in concise mode (would flood).
  }
  if (mode === "raw") out.push(`raw ${preview(raw, 2000)}`);
  return out;
}

/** A short, human one-liner for a tool call's primary argument (gw-tool-narration): the command
 * for Bash, the path for a file op, the pattern for a search, etc. Bounded and whitespace-collapsed
 * — it never dumps the full input (which can carry customer data). "" when nothing pithy is present. */
export function toolPreview(name: string, input: Record<string, unknown> | undefined): string {
  if (!input) return "";
  const KEYS = ["command", "file_path", "pattern", "path", "query", "url", "description", "prompt"];
  let v: unknown;
  for (const k of KEYS) {
    if (typeof input[k] === "string" && input[k]) {
      v = input[k];
      break;
    }
  }
  if (v === undefined) v = Object.values(input).find((x) => typeof x === "string" && x);
  return typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, 60) : "";
}

/** Parses one NDJSON line into at most one normalized event. Live text comes from
 * partial-message deltas; the final answer from the result line. A tool step surfaces from the
 * "assistant" message (name + arg preview); its redundant summary text is ignored. */
/** PURE: the model Claude Code's `system init` line says this run uses. Null for any other line. */
export function initModelOf(line: string): string | null {
  if (!line.includes('"init"')) return null;
  try {
    const l = JSON.parse(line) as { type?: string; subtype?: string; model?: unknown };
    return l?.type === "system" && l.subtype === "init" && typeof l.model === "string" && l.model ? l.model : null;
  } catch {
    return null;
  }
}

/** PURE: the per-model usage of a `result` line (for the context window of the run's own model). */
function modelUsageOf(line: string): Record<string, { contextWindow?: number }> | undefined {
  if (!line.includes('"modelUsage"')) return undefined;
  try {
    return (JSON.parse(line) as { modelUsage?: Record<string, { contextWindow?: number }> }).modelUsage;
  } catch {
    return undefined;
  }
}

/** PURE: the usage of a run, named after the model the run STARTED with (`init`), not the one with the most tokens in `modelUsage`: an Opus run whose
 *  side calls (or a resumed session's history) listed Sonnet with more tokens was shown as "Sonnet" (#699). Its context window is that model's own, when
 *  `modelUsage` lists it. `gateway`: the run went through the platform's gateway, so it has no account windows. */
export function usageOfRun(u: import("../core/contracts").TurnUsage, run: { model?: string | null; modelUsage?: Record<string, { contextWindow?: number }>; gateway?: boolean }): import("../core/contracts").TurnUsage {
  let out = u;
  if (run.model) {
    const entry = Object.entries(run.modelUsage ?? {}).find(([name]) => name === run.model || name.startsWith(`${run.model}[`));
    out = { ...out, model: run.model.replace(/^claude-/, ""), ...(entry?.[1].contextWindow ? { contextWindow: entry[1].contextWindow } : {}) };
  }
  return run.gateway ? { ...out, gateway: true } : out;
}

export function parseLine(line: string): TurnEvent | null {
  if (!line) return null;
  let rl: RawLine;
  try {
    rl = JSON.parse(line) as RawLine;
  } catch {
    return null; // not a JSON event line (stray log)
  }
  switch (rl.type) {
    case "stream_event": {
      if (rl.event == null) return null;
      const ev = rl.event as RawEvent;
      if (ev.type === "content_block_delta") {
        if (ev.delta?.type === "text_delta" && ev.delta.text) {
          return { kind: "text", text: ev.delta.text };
        }
      }
      // tool_use surfaces from the "assistant" message below (with its arg preview) — the
      // content_block_start event has the name but no input yet (it streams via deltas).
      return null;
    }
    case "assistant": {
      // A tool step, surfaced live (gw-tool-narration). The assistant message carries the full
      // tool_use block (name + input) just before the tool runs. Emit the FIRST tool_use with a
      // short arg preview; the assistant's own TEXT is ignored here (redundant with the streamed
      // text deltas, per the note above).
      const t = (rl.message?.content ?? []).find((b) => b?.type === "tool_use" && b.name);
      if (t?.name) return { kind: "tool", tool: t.name, text: toolPreview(t.name, t.input) };
      return null;
    }
    case "result":
      // Hitting --max-turns exits with is_error + subtype "error_max_turns". That's not a real
      // failure — the agent just ran out of its tool-loop budget — so deliver as DONE (the answer
      // streamed so far is preserved by the consumer; final may be empty and that's fine).
      if (rl.is_error && rl.subtype !== "error_max_turns") {
        const msg = rl.result || `claude turn failed (${rl.subtype ?? "error"})`;
        return { kind: "error", err: new Error(msg) };
      }
      if (rl.subtype === "error_max_turns") {
        return { kind: "done", final: rl.result ?? "", usage: parseUsage(rl), capped: true };
      }
      return { kind: "done", final: rl.result ?? "", usage: parseUsage(rl) };
    default:
      return null;
  }
}

/** Normalizes the result line's `usage` (+ cost) into a harness-neutral TurnUsage
 * (gw-command-statusline). Returns undefined when no usage is present. */
function parseUsage(rl: RawLine): import("../core/contracts").TurnUsage | undefined {
  const u = rl.usage;
  if (!u && rl.total_cost_usd == null) return undefined;
  const inputTokens = u?.input_tokens ?? 0;
  const cacheWriteTokens = u?.cache_creation_input_tokens ?? 0;
  const cacheReadTokens = u?.cache_read_input_tokens ?? 0;
  // Context occupancy = the PEAK single internal call (input + cache), not the summed totals
  // (which re-count the cached context every iteration → > window). Fall back to the
  // single-call sum when no per-iteration data is present.
  const iterCtx = (u?.iterations ?? []).map(
    (it) => (it.input_tokens ?? 0) + (it.cache_read_input_tokens ?? 0) + (it.cache_creation_input_tokens ?? 0),
  );
  const contextTokens = iterCtx.length ? Math.max(...iterCtx) : inputTokens + cacheReadTokens + cacheWriteTokens;
  // Primary model = the one that handled the most context this turn (a turn can use several,
  // e.g. haiku for sub-steps + opus for the main work); take its name + real context window.
  let model: string | undefined;
  let contextWindow: number | undefined;
  let bestTok = -1;
  for (const [name, v] of Object.entries(rl.modelUsage ?? {})) {
    const tok = (v.inputTokens ?? 0) + (v.cacheReadInputTokens ?? 0) + (v.cacheCreationInputTokens ?? 0);
    if (tok > bestTok) {
      bestTok = tok;
      model = name.replace(/^claude-/, ""); // "claude-opus-4-8[1m]" → "opus-4-8[1m]"
      contextWindow = v.contextWindow;
    }
  }
  return {
    inputTokens,
    cacheWriteTokens,
    cacheReadTokens,
    outputTokens: u?.output_tokens ?? 0,
    costUsd: rl.total_cost_usd,
    contextTokens,
    model,
    contextWindow,
    iterationsUsed: rl.num_turns,
  };
}

/** The Claude Code harness plug for the roster registry (A11). */
export function spec(): Spec {
  return {
    kind: KIND,
    image: IMAGE,
    configHome: CONFIG_HOME,
    identityHome: IDENTITY_HOME,
    // Keep ALL Claude Code state in the config volume (incl. the sibling ~/.claude.json
    // profile), so a destroy+recreate comes back fully configured (A2/A11).
    runEnv: { CLAUDE_CONFIG_DIR: CONFIG_HOME },
    // No container configured means THIS pod is the sandbox (local-exec): `claude` is spawned as a
    // direct child instead of through `podman exec`. That is what a Tonoman Cloud gateway does —
    // an agent is a row, so there is no per-agent container to exec into, and the pod boundary is
    // the isolation the container used to provide. A self-hosted roster still names a container
    // and still goes through podman, unchanged.
    newRunner: (p: RunnerParams) =>
      new Runner({
        container: p.container,
        local: !p.container,
        model: p.model,
        maxTurns: p.maxTurns,
        disallowedTools: p.disallowedTools,
        closedShell: p.closedShell,
        configHome: configHomeFor(p.agent),
      }),
    newEphemeralRunner: (p: EphemeralParams) =>
      new Runner({ container: p.volumesFrom, model: p.model, ephemeral: { volumesFrom: p.volumesFrom, image: p.image, env: p.env } }),
    loginArgs: ["claude", "auth", "login", "--claudeai"],
    statusArgs: ["claude", "auth", "status"],
    logoutArgs: ["claude", "auth", "logout"],
    credFile: `${CONFIG_HOME}/.credentials.json`, // headless login verifies this file changed
    // Observability (obs-adapter-hook): Claude Code traces via a post-turn Stop hook + a transcript
    // decoder. The runtime registers it on boot; the hook runs tonoman's own __trace-hook (zero-dep).
    telemetry: {
      kind: "hook",
      register: ({ configDir, cliPath }) => registerClaudeHook(configDir, cliPath),
    },
  };
}
