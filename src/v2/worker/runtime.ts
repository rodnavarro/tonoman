// The real TurnRuntime of the v2 worker: the roster from runtime-api, built the way v1 builds it.
//   roster -> Config -> wire() -> buildTurnDeps() -> makeActivities()
// `buildTurnDeps` is the same function v1's `run()` calls. Only the hooks that were Temporal's differ.
import { createRecapVault } from "./recapvault";
import { AsyncLocalStorage } from "node:async_hooks";
import { currentHarnessEnv } from "../../harness/turnharnessenv";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { agentConfigFromRegistry, agentLocalName, type RegistryAgent } from "../../core/controlplane";
import { createHash } from "node:crypto";
import type { Config, AgentConfig } from "../../config";
import { applyDefaults } from "../../config";
import type { Envelope } from "../../core/contracts";
import * as tokenstore from "../../worker/tokenstore";
import { buildTurnDeps, wire, startSkillPlane } from "../../worker/worker";
import { makeActivities, type TurnInput } from "../../worker/activities";
import { configHomeFor, lineTap } from "../../harness/claudecode";
import { createLoginSync, type LoginSync } from "./loginsync";
import { signedInAgents } from "./loginstatus";
import type { TurnUsage } from "../../core/contracts";
import { EventRecorder } from "./events";
import { ToolTracker, traced } from "./trace";
import { admit } from "../../worker/admit";
import { runtimeSkillRun } from "./skillrecord";
import { scheduleSpecs, scheduleRows, factsFor } from "../../worker/schedulespec";
import { dropWatch } from "../../worker/skills/drop-watch";
import { queueConversation } from "../channels/keys";
import { resolveCloudTokens } from "./secrets";
import { makeChannelScope } from "./channelview";
import { makeItemScope } from "./itemscope";
import { HubConnector } from "../channels/hub";
import type { ApiClient } from "./client";
import type { TurnRuntime } from "./turns";
import type { SkillRuntime } from "./skills";
import { WorkflowExecutionAlreadyStartedError } from "@temporalio/common";
import { AlreadyStarted } from "./client";
import { cliRun, createTurnCli } from "./turncli";
import { createVaultNote } from "./vaultnote";
import { createTurnNote } from "./turnnote";
import { getSkill } from "../../worker/skills/registry";
import { startLocalTools, currentTurnApi, currentTurnFiles, currentTurnToken, turnMedia, claimsOf, type LocalTools } from "./toolserver";
import { createConnections } from "./connections";
import { createTurnConnections } from "./turnconnections";
import { localToolsOf } from "../../worker/localtools";
import { receiptsOf } from "../../worker/activities";
import { createReceiptsTool } from "./receiptstool";
import { webFetchAnswer } from "../../web/fetch";
import { personRuns } from "./plaudpersons";
import { turnPolicyGate, type TurnCloud } from "./turnpolicy";
import { plaudPerPerson } from "../../worker/flowcfg";

/** PURE: the Claude session id of a session key. The queue holds the key, so the id comes from it. */
export function sessionIdOf(key: string): string {
  const h = createHash("sha256").update(key).digest("hex");
  // The shape of a UUID, which `claude --session-id` needs.
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export type { RosterRow } from "./rosterrow";
import { CLOUD_CHANNELS, canTakeTurns, rosterTag, type RosterRow } from "./rosterrow";
import { currentTurnMcp, withTurnMcpRequest } from "./turnmcp";
import type { AllowedTools } from "../../worker/promptblocks";
import { needsLogin } from "./inferenceroute";
import { finishSignIn, startSignIn } from "../../worker/authgate";
import { createSessionBook } from "./sessionbook";
import { alertLimit } from "./alertlimit";

/**
 * PURE (the identity file is given in): the roster rows that can take turns, as the Config `wire` takes. A row has one of two shapes,
 * by `source`:
 *  - "cloud": `config` IS the entry Cloud's roster serves. The v1 worker maps it with `agentConfigFromRegistry`, and so does this.
 *    The row id is the guid. The channel tokens come from the refs (`tokens`, read by secrets.ts); a row with no ref takes them from the environment in `wire`.
 *  - "file": the standalone file. `config.config` is the AgentConfig, and the row id is the agent's name. A file agent with no
 *    `config.config` is job-only and is left out.
 */
/** PURE: a Cloud roster row of a seat agent with ONE shared Claude login (the seat route, the Claude harness, not per person). */
export function sharedSeatRow(row: RosterRow): boolean {
  const e = row.config as unknown as RegistryAgent;
  return needsLogin({ inference_route: e.inferenceRoute ?? null, inference_provider: null }) && e.inferenceProvider !== "codex" && e.inferenceMode !== "per_user";
}

export function configFromRoster(agents: RosterRow[], o: { identityFile?: (name: string, text: string) => string | undefined; log?: (s: string) => void; tokens?: Map<string, { bot: string; app: string }>; servesLogins?: boolean; signedIn?: Set<string> } = {}): Config {
  const out: AgentConfig[] = [];
  for (const row of agents) {
    if ((row.source ?? "file") === "cloud") {
      const entry = row.config as unknown as RegistryAgent;
      // The channels v1 knows how to wire from a registry entry (as RegistryControlPlane.roster does).
      if (!CLOUD_CHANNELS.includes(entry.channel)) {
        o.log?.(`roster: skipping ${entry.name ?? row.id} - channel "${entry.channel}" is not wired here yet`);
        continue;
      }
      const identityFile = entry.identity ? o.identityFile?.(agentLocalName(entry), entry.identity) : undefined;
      // The tokens come from the refs, read by the worker (secrets.ts). A row with a ref whose file cannot be read is left out: it must not
      // fall back to the token of the environment, which is another agent's. A row with no ref keeps the environment (`wire` reads it).
      const t = o.tokens?.get(row.id);
      const teams = entry.channel === "teams";
      if (t && tokensMissing(row, t)) {
        o.log?.(`roster: skipping ${entry.name ?? row.id} - the ${!t.bot ? "bot" : "app"} token ref cannot be read`);
        continue;
      }
      const made = agentConfigFromRegistry(entry, { botToken: t?.bot ?? "", appToken: teams ? (entry.externalAppId ?? "") : (t?.app ?? ""), identityFile });
      // The login gate is per agent: only an agent on the seat route needs a Claude login. An agent on Bedrock, an API key or an endpoint
      // is asked nothing, whoever speaks (Cloud's inference route, second-brain#613). The pool-wide switch TONOMAN_GATEWAY_SERVES_LOGINS=1 on a
      // gateway still makes a seat agent ask nothing: the credential is then the gateway's, and a per-person agent bills the platform's
      // gateway credential (the operator's decision; off by default, and then the registry's own login mode and the v1 gate stay).
      if (!needsLogin(made, o.servesLogins)) out.push({ ...made, inference_mode: "shared", auth_state: "ok" });
      // A seat agent's one shared login is the runtime's to know (loginstatus.ts): signed in on this worker means ok, whatever Cloud's row says.
      else if (o.signedIn?.has(row.id) && made.inference_mode !== "per_user") out.push({ ...made, auth_state: "ok" });
      else out.push(made);
    } else if (canTakeTurns(row)) {
      out.push({ ...(row.config.config as object), name: row.id } as AgentConfig);
    }
  }
  const cfg = { agents: out } as Config;
  applyDefaults(cfg);
  return cfg;
}

/** Whether the tokens that a Cloud row names by ref are not all there: the bot token, and for Slack the app token too (a Teams agent has no app token). The one rule of the roster and of the refresh that looks again. */
export function tokensMissing(row: RosterRow, t: { bot: string; app: string }): boolean {
  const teams = (row.config as { channel?: string }).channel === "teams";
  return !t.bot || (!teams && !t.app);
}

/** Writes the identity text of an agent to a file, as v1 does (the harness takes a file). Failing to write is said and leaves the agent without it. */
export function writeIdentityFile(dir: string, log: (s: string) => void = () => {}): (name: string, text: string) => string | undefined {
  return (name, text) => {
    try {
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `${name.replace(/[^A-Za-z0-9_-]/g, "_")}.md`);
      fs.writeFileSync(file, text, "utf8");
      return file;
    } catch (e) {
      log(`roster: could not write the identity of ${name}: ${(e as Error).message}`);
      return undefined;
    }
  };
}

interface Built {
  version: number;
  /** The fingerprint of the registry values this build was made with (rosterTag). A rotated token changes it. */
  tag: string;
  wired: ReturnType<typeof wire>;
  admitDeps: Awaited<ReturnType<typeof buildTurnDeps>>["admitDeps"];
  /** The sign-in operations of the agents (the gate's), for a sign-in from the Hub's page. */
  authDeps: Awaited<ReturnType<typeof buildTurnDeps>>["authDeps"];
  activities: ReturnType<typeof makeActivities>;
  /** The Cloud rows that can take turns but were left out because a token ref could not be read. The refresh reads their refs again (a mounted secret may appear after the start). */
  skipped: RosterRow[];
  /** The capability plane of this build. It is closed when a newer build takes over. */
  plane?: Awaited<ReturnType<typeof startSkillPlane>>;
}

/** PURE: whether an agent answers on its own Claude login (the seat route, the Claude harness): only such an agent has a login file to keep. */
export function claudeSeat(cfg: Pick<AgentConfig, "inference_route" | "inference_provider"> | undefined): boolean {
  return !!cfg && (cfg.inference_route ?? "seat") === "seat" && cfg.inference_provider !== "codex";
}

/** PURE: a person as the config folder names them (configHomeFor): the same letters, so the login file and Cloud's copy (`claude.login:<agent>:<person>`)
 *  are the same person's. Empty when nothing is left. */
export function loginPerson(user?: string): string {
  return (user ?? "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 128);
}

/** PURE: the login a sign-in just wrote: into the folder of the person it was for (`owner`, cleaned as the folder cleans it), else the agent's one. */
export function signInLogin(agent: string, owner?: string): { agent: string; person?: string } {
  const person = loginPerson(owner);
  return person ? { agent, person } : { agent };
}

/** PURE: the login a turn of this agent answers on: the agent's one login, or the speaker's own on a per-person agent. Undefined when it has none to keep. */
export function loginOf(cfg: Pick<AgentConfig, "inference_route" | "inference_provider" | "inference_mode"> | undefined, agent: string, user?: string): { agent: string; person?: string } | undefined {
  if (!claudeSeat(cfg)) return undefined;
  const person = loginPerson(user);
  if (cfg?.inference_mode === "per_user") return person ? { agent, person } : undefined;
  return { agent };
}

/** The tools the running turn allows, for its prompt (promptblocks.ts): an MCP-ONLY turn (the operator's `only`) has its servers and not the `tonoman` command. */
export function turnPromptTools(): AllowedTools {
  const only = !!currentTurnMcp()?.only;
  return (tool) => (tool === "tonoman" ? !only : true);
}

export async function createTurnRuntime(client: ApiClient, signal: AbortSignal, log: (s: string) => void = () => {}, how: { inference?: string; servesLogins?: boolean } = {}): Promise<TurnRuntime & SkillRuntime> {
  /** The operator set TONOMAN_GATEWAY_SERVES_LOGINS on a gateway: the login gate asks nothing (off by default). */
  const servesLogins = !!how.servesLogins;
  /** What the queue says about the session of the turn that is running. */
  // The policy gate of a turn, with its one-minute memory of a yes (turnpolicy.ts).
  const policyGate = turnPolicyGate();
  const sessions = new AsyncLocalStorage<{ key: string; resume: boolean }>();
  // Which session each conversation resumes, across roster rebuilds: a repaired one is remembered (sessionbook.ts).
  const sessionBook = createSessionBook(sessionIdOf);
  // An agent's Claude login survives the pod: kept sealed in Cloud through runtime-api, restored when its file is missing (loginsync.ts).
  const logins: LoginSync = createLoginSync({ store: client, home: (agent, person) => configHomeFor(agent, person), log });
  /** The trace of the turn that is running. */
  const alerts = alertLimit();
  const traces = new AsyncLocalStorage<{ rec: EventRecorder; tools: ToolTracker; state: { usage?: TurnUsage } }>();
  // The connections of a WORK ITEM (a poll or a run of a skill): the item's own turn token and Cloud address are in its harness environment.
  const itemConnections = createTurnConnections({ connections: createConnections({ apiUrl: () => currentHarnessEnv()?.TONOMAN_API_URL ?? "" }), turnToken: () => currentHarnessEnv()?.TONOMAN_TOKEN });
  let built: Built | undefined;
  let building: Promise<Built> | undefined;
  // The loopback server of the worker's tools: one for the life of this runtime, started by the first turn that needs it, answering with the tools of the roster that was built last.
  let localTool: ((guid: string, speaker: string, group: string, command: string, body: Record<string, unknown>) => Promise<{ status: number; text: string }>) | undefined;
  let toolServerStarted: Promise<LocalTools> | undefined;
  const toolServer = (): Promise<LocalTools> =>
    (toolServerStarted ??= startLocalTools({ call: (...a) => (localTool ? localTool(...a) : Promise.resolve({ status: 503, text: "The tools are not ready yet." })) }).then((s) => {
      signal.addEventListener("abort", () => void s.close(), { once: true });
      return s;
    }));

  const build = async (): Promise<Built> => {
    const roster = await client.roster();
    if (!roster) throw new Error("the roster did not answer");
    const identityDir = process.env.TONOMAN_IDENTITY_DIR ?? path.join(process.env.TONOMAN_STATE_ROOT ?? path.join(os.homedir(), ".tonoman"), "identity");
    const tokens = await resolveCloudTokens(roster.agents, { log });
    // The seat agents' shared logins, asked of Claude Code once per build (not per message): the gate reads this, not Cloud's auth_state.
    const seatShared = servesLogins ? [] : roster.agents.filter((r) => (r.source ?? "file") === "cloud" && sharedSeatRow(r)).map((r) => r.id);
    // The logins come back from Cloud FIRST: a fresh worker has no file yet, and the check below must see the restored one (#573).
    await Promise.all(seatShared.map((id) => logins.adopt(id).catch((e) => log(`login: ${id}: ${(e as Error).message}`))));
    const signedIn = seatShared.length ? await signedInAgents(seatShared, (id) => configHomeFor(id)) : new Set<string>();
    // Said once per build, per agent: signed in or not. Never the account (Claude Code's answer names it).
    for (const id of seatShared) log(`login: ${id} ${signedIn.has(id) ? "is signed in on this worker" : "is not signed in on this worker"}`);
    const cfg = configFromRoster(roster.agents, { identityFile: writeIdentityFile(identityDir, log), log, tokens, servesLogins, signedIn });
    const only = new Set<string>();
    // The Hub chat is a channel of the v2 runtime only. Its replies are events of the turn's recorder.
    const hub = new HubConnector();
    const own = wire(cfg, only, { hub: () => hub });
    // An agent answers each conversation through the connector of that conversation's channel (channelview.ts).
    const wired = channels.view(own, { hub });
    const store = tokenstore.chooseStore(process.env, (name) => wired.get(name)?.cfg.guid);
    tokenstore.useStore(store);
    // The schedules a Skill needs are rows of the `schedule` table (the v2 home of v1's Temporal schedules). The
    // plan is `scheduleSpecs`, the same function v1 builds its Temporal schedules from.
    let ready: Awaited<ReturnType<typeof buildTurnDeps>> | undefined;
    const fill = async (name: string, group: "skills" | "drops"): Promise<void> => {
      if (!ready) return;
      const a = wired.get(name);
      const hasGrant = !!a?.cfg.skills?.some((t) => t.name === dropWatch.name);
      const connected = group === "drops" && a && hasGrant ? (await ready.drops.users(name).catch(() => [])).length : 0;
      const plan = scheduleSpecs(factsFor(name, a?.cfg, ready.voiceCreds.get(name), connected));
      const rows = scheduleRows(plan, { agentId: name, poolId: "" })[group].map(({ agentId: _a, poolId: _p, ...row }) => row);
      await client.putSchedules(name, group, rows);
    };
    const connections = createTurnConnections({ connections: createConnections({ apiUrl: () => currentTurnApi() ?? "" }), turnToken: currentTurnToken });
    const b = await buildTurnDeps({
      turnConnections: connections,
      promptTools: turnPromptTools,
      platformFailure: () => {
        const t = traces.getStore()?.tools;
        return t?.platformFailure ? { cause: t.platformFailure.cause, tool: t.platformFailure.tool, blocked: t.platformBlocked } : undefined;
      },
      // A login completed in the chat: Cloud is told through runtime-api (the worker has no Cloud address), and the new login is sealed at once.
      reportAuthState: async (agent, state, user, provider) => {
        await client.postAuthState(agent, state, provider, user);
        if (state === "ok" && provider === "claude") {
          const l = signInLogin(agent, user);
          await logins.save(l.agent, l.person).catch((e) => log(`login: ${agent}: ${(e as Error).message}`));
        }
      },
      // A tool call has the token in its own context; a poll or a run has it in the item's environment.
      // The context note of a turn: made from Cloud's answers for the token of THAT turn (turnnote.ts), because a v2 worker never runs the sync that makes v1's note.
      turnNote: createTurnNote({
        allowed: turnPromptTools,
        token: () => currentTurnToken() ?? currentHarnessEnv()?.TONOMAN_TOKEN,
        connections: createConnections({ apiUrl: () => currentTurnApi() ?? currentHarnessEnv()?.TONOMAN_API_URL ?? "" }),
        vaultNote: createVaultNote({ api: () => currentTurnApi() ?? currentHarnessEnv()?.TONOMAN_API_URL, token: () => currentTurnToken() ?? currentHarnessEnv()?.TONOMAN_TOKEN, log: (s) => log(s) }),
        describeSkill: (n) => getSkill(n)?.description,
        log: (s) => log(s),
      }),
      recapVault: createRecapVault({ api: () => currentTurnApi() ?? currentHarnessEnv()?.TONOMAN_API_URL, token: () => currentTurnToken() ?? currentHarnessEnv()?.TONOMAN_TOKEN }),
      cfg,
      signal,
      only,
      wired,
      store,
      // The record of a Skill's item lives in runtime-api, in this pool. Cloud's registry has no place for it in a v2 pool.
      skillRun: runtimeSkillRun(client, log),
      // A Skill's steer for a person is a message in the queue.
      ask: (agent, conversation, user, text, drewOn) =>
        client.sendMessage({ agent, conversation: queueConversation(channels.channel() ?? wired.get(agent)?.cfg.channel ?? "slack", agent, conversation), channel: channels.channel() ?? wired.get(agent)?.cfg.channel ?? "slack", user, text, fromSystem: true, drewOn }),
      // A Skill run started from a turn (a `!skill` command) is a work item. v1 tells "already started" by this error class.
      startSkill: async (workflowId, run) => {
        try {
          await client.startSkillRun(workflowId, run);
        } catch (e) {
          if (e instanceof AlreadyStarted) throw new WorkflowExecutionAlreadyStartedError("already started", workflowId, "skill");
          throw e;
        }
      },
      schedules: {
        ensureDrop: (name) => fill(name, "drops"),
        ensureVoice: (name) => fill(name, "skills"),
        ensureAgenda: (name) => fill(name, "skills"),
        pauseVoice: (name) => fill(name, "skills"),
      },
    });
    // The web fetch tool is the worker's own (one text with the v1 broker, src/web/fetch.ts); the rest are localtools.ts.
    const receipts = createReceiptsTool({ receiptsOf: (guid) => receiptsOf(wired.get(guid)?.cfg.skills), api: currentTurnApi, token: currentTurnToken, turnFiles: currentTurnFiles });
    localTool = (guid, speaker, group, command, body) =>
      group === "web" && command === "fetch" ? webFetchAnswer(body) : group === "receipts" ? receipts(guid, speaker, command, body) : b.localTool(guid, speaker, group, command, body);
    // The queue owns sessions. `key` is what the turn code asked for (v1's `<conversation>#<user>`,
    // plus `@codex`); the queue's key adds `~<n>` after a `/new`.
    const queueKey = (key: string): string => {
      const s = sessions.getStore();
      if (!s) return key;
      const base = s.key.replace(/~\d+$/, "");
      return key.startsWith(base) ? s.key + key.slice(base.length) : key;
    };
    // Every harness run of a turn goes through here, so its events are recorded.
    // The `tonoman` command of a turn is made from its turn token (turncli.ts), in the folder the turn users may read when they are on.
    const installCli = createTurnCli(
      process.env.TONOMAN_TURN_USERS === "on"
        ? process.env.TONOMAN_TOOLS_DIR || "/srv/tonoman/tools"
        : path.join(process.env.TONOMAN_STATE_ROOT ?? path.join(os.homedir(), ".tonoman"), "_cli"),
    );
    const agent = (name: string) => {
      const a = b.deps.agent(name);
      if (!a) return a;
      const aRun = cliRun(a.run.bind(a) as never, installCli, {
        tools: toolServer,
        // The groups come from the agent's skills as the roster has them now, not from the request.
        groupsOf: (guid) => {
          const w = wired.get(guid);
          // The web group comes from the agent's granted tools, the others from its skills.
          return w ? [...localToolsOf(w.cfg), ...(w.cfg.granted_tools?.includes("web-fetch") ? ["web"] : []), ...(receiptsOf(w.cfg.skills) ? ["receipts"] : [])] : [];
        },
      }) as typeof a.run;
      return { ...a, run: (...args: Parameters<typeof a.run>) => {
        const t = traces.getStore();
        // Through the gateway the model is the one the gateway forwards (a Bedrock id), not the agent's alias ("sonnet").
        const gw = currentHarnessEnv()?.ANTHROPIC_MODEL;
        if (gw) args = [{ ...args[0], model: gw }, ...args.slice(1)] as typeof args;
        // The operator's MCP servers of this turn (turnmcp.ts): the config file and the servers' names, never a header value.
        args = [withTurnMcpRequest(args[0]), ...args.slice(1)] as typeof args;
        // The agent's time zone (the roster's): the run's TZ, so the harness's "today" is the agent's day (secondbrain.ts nowLine says it in words).
        if (a.cfg.timezone) args = [{ ...args[0], timezone: a.cfg.timezone }, ...args.slice(1)] as typeof args;
        const run = aRun(...args);
        return t ? traced(run, t.rec, t.tools, t.state, args[0].prompt, args[0].model) : run;
      } };
    };
    const deps = {
      ...b.deps,
      agent,
      claimSession: async (_agent: string, key: string) => sessionBook.claim(queueKey(key), sessions.getStore()?.resume ?? false),
      // The repair after a resume that found no session (new homes after a restart): a new id, which the book remembers, so the next
      // turn resumes it instead of failing on the key's own id again (sessionbook.ts).
      resetSession: async (_agent: string, key: string) => sessionBook.reset(queueKey(key)),
    };
    // The plane a Skill run spawns its CLI through, as v1 starts it.
    const plane = await startSkillPlane(deps, signal);
    // The rows of every agent, as v1 sets its Temporal schedules at start. A failure is said, and does not stop the worker.
    ready = b;
    for (const name of wired.keys()) {
      await fill(name, "skills").catch((e) => log(`schedules of ${name} (skills): ${(e as Error).message}`));
      await fill(name, "drops").catch((e) => log(`schedules of ${name} (drops): ${(e as Error).message}`));
    }
    log(`roster ${roster.version}: ${wired.size} agent(s) can take turns`);
    // Each agent that answers on its own Claude login: a login already here is kept in Cloud once, a missing one comes back. Never delays the build.
    for (const [name, a] of wired) if (claudeSeat(a.cfg) && !seatShared.includes(name)) void logins.adopt(name).catch((e) => log(`login: ${name}: ${(e as Error).message}`));
    const skipped = roster.agents.filter((row) => (row.source ?? "file") === "cloud" && canTakeTurns(row) && tokens.has(row.id) && tokensMissing(row, tokens.get(row.id)!));
    return { version: roster.version, tag: rosterTag(roster.agents), skipped, wired, admitDeps: b.admitDeps, authDeps: b.authDeps, activities: makeActivities(deps as typeof b.deps), plane };
  };

  /** The runtime of the current roster. It is built again when the roster version changes. */
  const refresh = async (): Promise<Built> => {
    if (built) {
      const r = await client.roster(built.version, built.tag).catch(() => null); // 304 or a failure: keep what we have. A new version or new values: build again.
      if (!r) {
        // The roster is the same, but an agent that was left out for a secret that could not be read may have its secret now (a mounted secret that shows up after the start): the refs of the skipped agents are read
        // again each time (a file read each), and the runtime is built again when one of them is complete. It says so once: the next build has no such agent.
        const now = built.skipped.length ? await resolveCloudTokens(built.skipped, {}).catch(() => undefined) : undefined; // no log: it would say "cannot be read" at every interval
        const ready = built.skipped.filter((row) => now?.get(row.id) && !tokensMissing(row, now.get(row.id)!));
        if (!ready.length) return built;
        for (const row of ready) log(`roster: ${row.id} can take turns now (its secret is there)`);
      }
    }
    building ??= build().finally(() => (building = undefined));
    const next = await building;
    if (built && built !== next) void built.plane?.close().catch(() => {}); // the old build's plane. Its other timers keep running (a known limit).
    built = next;
    return built;
  };
  // Inside a work item, `current` is the runtime the item took when it started (itemscope.ts).
  const { current, scope } = makeItemScope(refresh);
  // The item's channel and the view that follows it (channelview.ts). `build` reads `channels` only when it runs.
  const channels = makeChannelScope(scope);

  return {
    scope: channels.scope,
    async adopt(agent: string, conversation: string, channelRef: unknown) {
      (await current()).wired.get(agent)?.conn.adopt?.(conversation, channelRef);
    },
    async admit(agent: string, env: Envelope, cloud?: TurnCloud) {
      const b = await current();
      const a = b.wired.get(agent);
      if (!a) return null;
      // The gate must never start a sign-in for a login that is here: look again, after a restore, before it decides (#573).
      if (!servesLogins && a.cfg.auth_state !== "ok" && a.cfg.inference_mode !== "per_user" && claudeSeat(a.cfg)) {
        await logins.restore(agent).catch((e) => log(`login: ${agent}: ${(e as Error).message}`));
        if ((await signedInAgents([agent], (id) => configHomeFor(id))).has(agent)) a.cfg.auth_state = "ok";
      }
      // POLICY-AGENT-GATE (#401): with Cloud's token for this turn, the policy check asks Cloud's turn route, for Slack, Teams and the runtime's own messages.
      const deps = cloud ? { ...b.admitDeps, policies: { check: async (_name: string, who: { slackUserId: string }) => policyGate(cloud, agent, who.slackUserId) } } : b.admitDeps;
      return admit(deps, agent, a, env);
    },
    async runTurn(input: TurnInput, session) {
      const b = await current();
      const rec = session.rec;
      const tools = new ToolTracker(rec);
      const state: { usage?: TurnUsage } = {};
      // The login this turn answers on (its agent's, or the speaker's own on a per-person agent): back from Cloud if its file is gone, and kept again
      // after the turn if Claude Code refreshed it. A failure is said in the log and never stops the turn.
      const login = loginOf(b.wired.get(input.agent)?.cfg, input.agent, input.user);
      if (login) await logins.restore(login.agent, login.person).catch((e) => log(`login: ${login.agent}: ${(e as Error).message}`));
      try {
        await sessions.run({ key: session.key, resume: session.resume }, () =>
          traces.run({ rec, tools, state }, () => lineTap.run((l) => tools.feed(l), () => turnMedia.run(input.mediaPaths ?? [], () => b.activities.runTurn(input)))),
        );
      } finally {
        if (login) await logins.save(login.agent, login.person).catch((e) => log(`login: ${login.agent}: ${(e as Error).message}`));
        // The platform's failure, said in the log once per turn: the cause and the tool, never the person's words (#699).
        const pf = tools.platformFailure;
        if (pf) log(`turn: ${input.agent} platform tool failure: ${pf.cause} (${pf.tool}); ${tools.platformBlocked ? "no tool answered: the person was given the fixed line" : "other tools answered: the model's answer stands"}`);
        // The team is told once per agent and cause an hour (Cloud's alert, through runtime-api); a refusal there never touches the turn.
        if (pf && alerts.due(input.agent, pf.cause)) {
          client.postAlert(input.agent, { cause: pf.cause, tool: pf.tool, detail: pf.detail }).catch((e) => log(`turn: ${input.agent} alert not sent: ${(e as Error).message}`));
        }
      }
      return { usage: state.usage };
    },
    async postNotice(input) {
      return (await current()).activities.postNotice(input);
    },
    /** A sign-in from the Hub's page (second-brain#626): the gate's own calls, with no channel. */
    async signInStart(agent: string, user?: string) {
      const b = await current();
      return b.wired.get(agent) ? startSignIn(b.authDeps, agent, user) : ({ ok: false, reason: "this agent is not in the roster" } as const);
    },
    async signInFinish(agent: string, user: string | undefined, speaker: string, code: string) {
      const b = await current();
      if (!b.wired.get(agent)) return { ok: false, reason: "this agent is not in the roster" } as const;
      const done = await finishSignIn(b.authDeps, agent, user, speaker, code);
      // The new login is kept in Cloud at once, so a restart a minute later does not sign the agent out again.
      if (done.ok) {
        const l = signInLogin(agent, user);
        await logins.save(l.agent, l.person).catch((e) => log(`login: ${agent}: ${(e as Error).message}`));
      }
      return done;
    },
    /** Builds the runtime when it has not been built, or when the roster changed. Fills the schedule rows. */
    async refresh() {
      await current();
    },
    async skillActs() {
      return (await current()).activities as unknown as Awaited<ReturnType<SkillRuntime["skillActs"]>>;
    },
    startSkillRun: (workflowId, run, parent) => client.startSkillRun(workflowId, run, parent),
    /** The Plaud login of the work item that runs (voiceoverlay.ts): read from Cloud with the item's own turn token. */
    async plaudLogin(agent: string, person?: string) {
      const a = (await current()).wired.get(agent);
      if (!a || !(a.cfg.connections ?? []).some((c) => c.kind === "plaud")) return undefined;
      const perPerson = plaudPerPerson(a.cfg.flows?.voice);
      if (perPerson && !person) return undefined; // the tick of a per-person agent reads no recording
      // The person of the item is the person in ITS OWN token: Cloud gives that person's login, and the flow announces to the person named here. They must be the same, or one person's recordings would be told to another.
      if (perPerson && claimsOf(currentHarnessEnv()?.TONOMAN_TOKEN ?? "")?.user !== person) return "not_connected" as const;
      const creds = await itemConnections.plaudCreds(agent, perPerson ? { label: "mine", user: person } : { label: "shared" }).catch(() => undefined);
      return creds ? { perPerson, ...(perPerson ? { user: person } : {}), creds } : ("not_connected" as const);
    },
    /** The tick of an agent whose Plaud is per person: one poll for each person with a connected login (plaudpersons.ts). Undefined for any other agent. */
    async personPolls(agent: string, input: Record<string, unknown>) {
      const a = (await current()).wired.get(agent);
      if (!a || !plaudPerPerson(a.cfg.flows?.voice)) return undefined;
      return personRuns(a.cfg, { ...input, agent });
    },
  };
}
