// Starts the inbound side of the channels that keep a connection: one Slack receiver per Slack
// agent in the database (docs/v2/contract.md, Seam 3). A scan runs every few seconds, so an agent that
// Cloud or the config adds starts a receiver, and one that leaves stops it. Each receiver runs under
// an advisory lock (`slacklock.ts`), so only one runtime-api instance reads each agent's socket.
import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { SlackConnector } from "../../connector/slack";
import type { Connector } from "../../core/contracts";
import { agentConfigFromRegistry, type RegistryAgent } from "../../core/controlplane";
import { resolveCloudTokens, secretsDir, type CloudTokens } from "../worker/secrets";
import { startInboundReceiver, type InboundReceiver } from "./slacklock";

export interface SlackAgent {
  id: string;
  poolId: string;
  appToken: string;
  botToken: string;
  allowedUsers?: string[];
  /** The Slack workspace of the agent, when it is known. A frame of another team is dropped by the connector. */
  teamId?: string;
}

interface Row {
  id: string;
  /** The values of the row's registry refs, from runtime-api's own call to Cloud. */
  resolved?: { botToken?: string; appToken?: string };
  pool_id: string;
  /** "cloud": `config` is the raw entry Cloud serves, and its tokens are refs. "file" (or absent): `config.config` is the AgentConfig. */
  source?: string;
  config: { config?: { channel?: string; slack?: { app_token?: string; bot_token?: string; allowed_users?: string[]; team_id?: string } } };
}

/**
 * PURE: the agents that take Slack messages and have both tokens.
 *  - A file agent has its tokens in its config.
 *  - A Cloud agent has refs. Its tokens are `tokens` (read from the mount by `resolveCloudTokens`). If a ref could not be read,
 *    the agent is left out. It never gets the environment tokens, which belong to another agent.
 * The environment tokens (v1's `SLACK_APP_TOKEN` and `SLACK_BOT_TOKEN`) go to ONE agent that has no tokens and no refs. Given to
 * two, they would open the same Socket Mode app twice, and Slack splits the events between the sockets.
 */
export function slackAgentsOf(rows: Row[], env: NodeJS.ProcessEnv, tokens: Map<string, CloudTokens> = new Map()): SlackAgent[] {
  type Candidate = { id: string; poolId: string; allowedUsers?: string[]; teamId?: string; app?: string; bot?: string; bare: boolean };
  const found: Candidate[] = [];
  for (const r of rows) {
    if ((r.source ?? "file") === "cloud") {
      const entry = r.config as unknown as RegistryAgent;
      if (entry.channel !== "slack") continue;
      const t = tokens.get(r.id);
      // Only `slack.allowed_users` is read from the mapped config; the tokens given here are not used for anything else.
      const mapped = agentConfigFromRegistry(entry, { botToken: t?.bot ?? "", appToken: t?.app ?? "" }).slack;
      const allowedUsers = mapped?.allowed_users;
      const teamId = mapped?.team_id || undefined;
      if (!t) found.push({ id: r.id, poolId: r.pool_id, allowedUsers, teamId, bare: true });
      else if (t.bot && t.app) found.push({ id: r.id, poolId: r.pool_id, allowedUsers, teamId, app: t.app, bot: t.bot, bare: false });
      // else: a ref that cannot be read. Left out, and not bare.
      continue;
    }
    const c = r.config?.config;
    if (!c || (c.channel ?? (c.slack ? "slack" : undefined)) !== "slack") continue;
    const s = c.slack;
    if (s?.app_token && s?.bot_token) found.push({ id: r.id, poolId: r.pool_id, allowedUsers: s.allowed_users, teamId: s.team_id || undefined, app: s.app_token, bot: s.bot_token, bare: false });
    else found.push({ id: r.id, poolId: r.pool_id, allowedUsers: s?.allowed_users, teamId: s?.team_id || undefined, bare: true });
  }
  const bare = found.filter((f) => f.bare);
  const useEnv = bare.length === 1 && !!env.SLACK_APP_TOKEN && !!env.SLACK_BOT_TOKEN;
  const out: SlackAgent[] = [];
  for (const f of found) {
    if (!f.bare) out.push({ id: f.id, poolId: f.poolId, appToken: f.app!, botToken: f.bot!, allowedUsers: f.allowedUsers, teamId: f.teamId });
    else if (useEnv) out.push({ id: f.id, poolId: f.poolId, appToken: env.SLACK_APP_TOKEN!, botToken: env.SLACK_BOT_TOKEN!, allowedUsers: f.allowedUsers, teamId: f.teamId });
  }
  return out;
}

/**
 * PURE: one socket for each Slack app. Two sockets on one app lose messages (Slack splits the events between them), so of the agents of one pool that
 * have the same app token the FIRST in the order given keeps its socket and the others get none. `say` is told who was skipped and who keeps the app,
 * never a token (the tokens are compared by a hash, in memory only).
 */
export function dedupeByApp(agents: SlackAgent[], say: (line: string) => void): SlackAgent[] {
  const owner = new Map<string, string>();
  const kept: SlackAgent[] = [];
  for (const a of agents) {
    const key = createHash("sha256").update(JSON.stringify([a.poolId, a.appToken])).digest("hex");
    const first = owner.get(key);
    if (first === undefined) {
      owner.set(key, a.id);
      kept.push(a);
    } else say(`channels: agent ${a.id} has the same Slack app as agent ${first}: it gets no socket (two sockets on one app lose messages)`);
  }
  return kept;
}

function groupByPool<T extends { pool_id: string }>(rows: T[]): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const r of rows) (m.get(r.pool_id) ?? m.set(r.pool_id, []).get(r.pool_id)!).push(r);
  return m;
}

/**
 * The options of the connector of one agent. When the agent's Slack team is known, a frame of another team is dropped, and said once a minute by agent
 * (never the team, never a token).
 */
export function connectorOptions(a: SlackAgent, log: (line: string) => void, now: () => number = Date.now): { appToken: string; botToken: string; allowedUsers?: string[]; expectedTeam?: string; onForeignTeam: () => void } {
  let said = -Infinity;
  let dropped = 0;
  return {
    appToken: a.appToken,
    botToken: a.botToken,
    allowedUsers: a.allowedUsers,
    expectedTeam: a.teamId,
    onForeignTeam: () => {
      dropped++;
      if (now() - said >= 60_000) {
        said = now();
        log(`channels: agent ${a.id}: dropped a Slack frame of another workspace (${dropped} so far)`);
      }
    },
  };
}

export interface SlackInboundOptions {
  env: NodeJS.ProcessEnv;
  scanMs?: number;
  retryMs?: number;
  /** Resolves the `registry:` refs of the agents of a pool (cloud/refs.ts). Without it, a registry ref gives no socket. */
  refs?: { resolve(poolId: string, rows: { id: string; source?: string; config: unknown }[]): Promise<Map<string, { botToken?: string; appToken?: string }>> };
  /** Where the mounted secrets are read from. Default `$TONOMAN_SECRETS_DIR`, else /etc/tonoman/secrets. */
  secretsDir?: string;
  log?: (line: string) => void;
  /** For tests: the connector of one agent. */
  makeConnector?: (a: SlackAgent) => Connector;
}

export interface SlackInbound {
  /** The ids of the agents this instance has a receiver for (it may be waiting for the lock). */
  running(): string[];
  stop(): Promise<void>;
}

export function startSlackInbound(db: Pool, o: SlackInboundOptions): SlackInbound {
  const log = o.log ?? (() => {});
  // A ref that cannot be read is said once, not at each scan. It is said again if it works and then fails again.
  let said = new Set<string>();
  const sayOnce = (line: string) => {
    if (said.has(line)) return;
    said.add(line);
    log(line);
  };
  const receivers = new Map<string, { key: string; r: InboundReceiver }>();
  let stopped = false;

  const scan = async (): Promise<void> => {
    const rows = (await db.query("SELECT id, pool_id, source, config FROM agent WHERE enabled ORDER BY id")).rows as Row[];
    // Only the Slack agents of the runtime's own pools that are Cloud rows have refs to read; the values stay in this process's memory.
    const cloudSlack = rows.filter((r) => r.source === "cloud" && (r.config as unknown as RegistryAgent).channel === "slack");
    // The values of the registry refs, asked for each pool with that pool's own rows. A failure leaves those agents out and stops no other.
    const withValues: Row[] = [];
    for (const [pool, group] of groupByPool(cloudSlack)) {
      const got = await o.refs?.resolve(pool, group).catch(() => undefined);
      for (const r of group) withValues.push(got?.has(r.id) ? { ...r, resolved: got.get(r.id) } : r);
    }
    const lines: string[] = [];
    const tokens = await resolveCloudTokens(withValues, { dir: o.secretsDir ?? secretsDir(o.env), log: (l) => lines.push(l) });
    for (const l of lines) sayOnce(l);
    const skipped: string[] = [];
    const want = new Map(dedupeByApp(slackAgentsOf(rows, o.env, tokens), (l) => skipped.push(l)).map((a) => [a.id, a]));
    said = new Set([...said].filter((l) => lines.includes(l) || skipped.includes(l)));
    for (const l of skipped) sayOnce(l);
    for (const [id, cur] of receivers) {
      const a = want.get(id);
      // A changed token restarts the receiver.
      if (!a || cur.key !== `${a.poolId}|${a.appToken}|${a.botToken}|${a.teamId ?? ""}`) {
        receivers.delete(id);
        await cur.r.stop();
      }
    }
    for (const a of want.values()) {
      if (receivers.has(a.id) || stopped) continue;
      const connector = o.makeConnector?.(a) ?? new SlackConnector(connectorOptions(a, log));
      receivers.set(a.id, {
        key: `${a.poolId}|${a.appToken}|${a.botToken}|${a.teamId ?? ""}`,
        r: startInboundReceiver(db, { poolId: a.poolId, agentId: a.id, lockKey: `slack:${a.id}`, connector, retryMs: o.retryMs, log }),
      });
    }
  };
  let scanning = Promise.resolve();
  const tick = () => {
    scanning = scanning.then(scan).catch((e) => log(`channels: scan failed: ${(e as Error).message}`));
  };
  tick();
  const timer = setInterval(tick, o.scanMs ?? 10_000);
  timer.unref();

  return {
    running: () => [...receivers.keys()],
    async stop() {
      stopped = true;
      clearInterval(timer);
      await scanning;
      await Promise.all([...receivers.values()].map((x) => x.r.stop()));
      receivers.clear();
    },
  };
}
