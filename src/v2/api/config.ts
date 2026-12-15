// The configuration file of a standalone runtime (docs/v2/contract.md, "Configuration of a standalone
// runtime"). A token is never in the file: the file names the environment variable that holds it.
// runtime-api stores the sha256 of each token on the pool.
import { promises as fs } from "node:fs";
import type { Pool } from "pg";
import { hashToken } from "./server";
import { parseBudget, type Budget } from "../gateway/budget";
import { checkTurnMcpConfig, type TurnMcpServerConfig } from "./turnmcp";

export interface PoolConfig {
  name: string;
  slots?: number;
  appTokenEnv?: string;
  workerTokenEnv?: string;
  /** The variable that holds the one-time token from the Hub's enrol command. Used once, when the pool has no Cloud credential. */
  cloudEnrolEnv?: string;
}
export interface AgentConfig {
  id: string;
  pool: string;
  /** What a job's agent is told. A turn agent may leave it out. */
  instructions?: string;
  model?: string;
  tools?: boolean;
  /** The agent's full v1 configuration (the value `wire` takes). With it the agent can take turns. Without it, it is job-only. */
  config?: Record<string, unknown>;
  /** What the agent may use through the gateway, for the agent and for each person, by day and by month (gateway/budget.ts). */
  budget?: Budget;
}
export interface RuntimeConfig {
  pools: PoolConfig[];
  agents: AgentConfig[];
  /** The MCP servers of agents' turns, by agent id (turnmcp.ts). Header values are named by variable, never written here. */
  turnMcpServers?: TurnMcpServerConfig[];
}

/** The default for a pool that sets no `slots`, and the most a pool may set. */
export const DEFAULT_SLOTS = 4;
export const MAX_SLOTS = 100_000;

/** Reads and checks the file. Throws a message a person can act on. */
export async function readConfig(file: string): Promise<RuntimeConfig> {
  const raw = JSON.parse(await fs.readFile(file, "utf8")) as Partial<RuntimeConfig>;
  const pools = raw.pools ?? [];
  const agents = raw.agents ?? [];
  const names = new Set<string>();
  for (const p of pools) {
    if (!p.name) throw new Error("config: a pool has no name");
    if (names.has(p.name)) throw new Error(`config: the pool "${p.name}" is listed twice`);
    names.add(p.name);
    // The most items the pool runs at once. A bad value would hold every claim back (0), or cut the pool to nothing (a string), so it stops the start.
    if ("slots" in p && p.slots !== undefined && !(typeof p.slots === "number" && Number.isInteger(p.slots) && p.slots >= 1 && p.slots <= MAX_SLOTS)) {
      throw new Error(`config: the pool "${p.name}" has slots ${JSON.stringify(p.slots) ?? "that are not a number"}: slots must be a whole number from 1 to ${MAX_SLOTS}, or left out (the default is ${DEFAULT_SLOTS})`);
    }
  }
  for (const a of agents) {
    if (!a.id || (typeof a.instructions !== "string" && !a.config)) throw new Error(`config: agent "${a.id ?? "?"}" needs an id, and instructions or a config`);
    if (!names.has(a.pool)) throw new Error(`config: agent "${a.id}" names the pool "${a.pool}", which is not listed`);
    if (a.budget !== undefined) a.budget = parseBudget(a.budget, `config: agent "${a.id}" budget`);
  }
  const turnMcpServers = checkTurnMcpConfig(raw.turnMcpServers);
  return { pools, agents, ...(turnMcpServers.length ? { turnMcpServers } : {}) };
}

/** Creates or updates the pools and the agents. `env` holds the tokens the file names. */
export async function applyConfig(db: Pool, cfg: RuntimeConfig, env: NodeJS.ProcessEnv, defaultModel?: string): Promise<void> {
  const hashOf = (name?: string, what = "token"): string | null => {
    if (!name) return null;
    const v = env[name];
    if (!v) throw new Error(`config: the ${what} variable ${name} is not set`);
    return hashToken(v);
  };
  for (const p of cfg.pools) {
    // A recap needs two slots at once (its run waits for its turn), so a pool of one slot cannot finish one (queue/work.ts keeps one slot back for the turn).
    if ((p.slots ?? DEFAULT_SLOTS) < 2) console.error(`runtime-api: the pool "${p.name}" has 1 slot: a recap cannot finish (its run and its turn need two slots); use 2 or more`);
    await db.query(
      `INSERT INTO pool (id, name, slots_cap, token_hash, app_token_hash) VALUES ($1, $1, $2, $3, $4)
       ON CONFLICT (id) DO UPDATE SET slots_cap = excluded.slots_cap, token_hash = excluded.token_hash, app_token_hash = excluded.app_token_hash`,
      [p.name, p.slots ?? DEFAULT_SLOTS, hashOf(p.workerTokenEnv, "worker token"), hashOf(p.appTokenEnv, "app token")],
    );
  }
  // An agent that is no longer in the file no longer has schedules.
  await db.query("DELETE FROM schedule WHERE pool_id = ANY($1) AND NOT (agent_id = ANY($2))", [cfg.pools.map((p) => p.name), cfg.agents.map((a) => a.id)]);
  for (const a of cfg.agents) {
    const config = { instructions: a.instructions ?? "", model: a.model ?? defaultModel ?? null, tools: a.tools === true, ...(a.budget ? { budget: a.budget } : {}), ...(a.config ? { config: a.config } : {}) };
    await db.query(
      `INSERT INTO agent (id, pool_id, config, config_version, source) VALUES ($1, $2, $3, 1, 'file')
       ON CONFLICT (id) DO UPDATE SET pool_id = excluded.pool_id, config = excluded.config,
         config_version = CASE WHEN agent.config = excluded.config AND agent.pool_id = excluded.pool_id THEN agent.config_version ELSE agent.config_version + 1 END
         WHERE agent.source = 'file'`,
      [a.id, a.pool, JSON.stringify(config)],
    );
  }
}
