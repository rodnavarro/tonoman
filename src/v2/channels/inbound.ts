// Starts the inbound side of the channels that keep a connection: one Slack receiver per Slack
// agent in the database (docs/v2/contract.md, Seam 3). A scan runs every few seconds, so an agent that
// Cloud or the config adds starts a receiver, and one that leaves stops it. Each receiver runs under
// an advisory lock (`slacklock.ts`), so only one runtime-api instance reads each agent's socket.
import type { Pool } from "pg";
import { SlackConnector } from "../../connector/slack";
import type { Connector } from "../../core/contracts";
import { startInboundReceiver, type InboundReceiver } from "./slacklock";

export interface SlackAgent {
  id: string;
  poolId: string;
  appToken: string;
  botToken: string;
  allowedUsers?: string[];
}

interface Row {
  id: string;
  pool_id: string;
  config: { config?: { channel?: string; slack?: { app_token?: string; bot_token?: string; allowed_users?: string[] } } };
}

/** PURE: the agents that take Slack messages and have both tokens. The tokens come from the agent's config, then the environment (as v1 reads them). */
export function slackAgentsOf(rows: Row[], env: NodeJS.ProcessEnv): SlackAgent[] {
  const out: SlackAgent[] = [];
  for (const r of rows) {
    const c = r.config?.config;
    if (!c) continue; // a job-only agent
    const channel = c.channel ?? (c.slack ? "slack" : undefined);
    if (channel !== "slack") continue;
    const appToken = c.slack?.app_token || env.SLACK_APP_TOKEN || "";
    const botToken = c.slack?.bot_token || env.SLACK_BOT_TOKEN || "";
    if (!appToken || !botToken) continue;
    out.push({ id: r.id, poolId: r.pool_id, appToken, botToken, allowedUsers: c.slack?.allowed_users });
  }
  return out;
}

export interface SlackInboundOptions {
  env: NodeJS.ProcessEnv;
  scanMs?: number;
  retryMs?: number;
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
  const receivers = new Map<string, { key: string; r: InboundReceiver }>();
  let stopped = false;

  const scan = async (): Promise<void> => {
    const rows = (await db.query("SELECT id, pool_id, config FROM agent WHERE enabled")).rows as Row[];
    const want = new Map(slackAgentsOf(rows, o.env).map((a) => [a.id, a]));
    for (const [id, cur] of receivers) {
      const a = want.get(id);
      // A changed token restarts the receiver.
      if (!a || cur.key !== `${a.poolId}|${a.appToken}|${a.botToken}`) {
        receivers.delete(id);
        await cur.r.stop();
      }
    }
    for (const a of want.values()) {
      if (receivers.has(a.id) || stopped) continue;
      const connector = o.makeConnector?.(a) ?? new SlackConnector({ appToken: a.appToken, botToken: a.botToken, allowedUsers: a.allowedUsers });
      receivers.set(a.id, {
        key: `${a.poolId}|${a.appToken}|${a.botToken}`,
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
