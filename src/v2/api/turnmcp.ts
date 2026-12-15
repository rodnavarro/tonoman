// The MCP servers that the operator gives an agent's TURNS (docs/v2/contract.md, "MCP servers of a turn"). The runtime config lists them by agent id:
// `turnMcpServers: [{ agent, name, url, headersEnv: { "<Header>": "<ENV_NAME>" } }]`. A header value is a credential: it is read from runtime-api's
// environment at start (the operator mounts it from a Secret), and it goes only into the claim of that agent's turn, never into the work row, the roster, a
// trace or a log. The same check as a job's servers applies (`validateMcpServers` and `TONOMAN_JOB_MCP_ALLOWED_HOSTS`). An error names the entry, the server
// and the variable, never a value.
import { validateMcpServers, type McpHttpServer } from "../mcpservers";

export interface TurnMcpServerConfig {
  /** The agent id (a Cloud agent's id, or a file agent's). */
  agent: string;
  name: string;
  url: string;
  /** Header name -> the environment variable of runtime-api that holds its value. */
  headersEnv?: Record<string, string>;
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/** PURE: checks the shape of the config list (read from the file). Throws a message a person can act on. */
export function checkTurnMcpConfig(v: unknown): TurnMcpServerConfig[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw new Error("config: turnMcpServers must be a list");
  return v.map((raw, i) => {
    const at = `config: turnMcpServers[${i}]`;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${at} must be an object`);
    const e = raw as Record<string, unknown>;
    for (const k of Object.keys(e)) if (!["agent", "name", "url", "headersEnv"].includes(k)) throw new Error(`${at}: "${k}" is not known (agent, name, url, headersEnv)`);
    if (typeof e.agent !== "string" || !e.agent) throw new Error(`${at} needs an agent id`);
    if (typeof e.name !== "string" || typeof e.url !== "string") throw new Error(`${at} (agent "${e.agent}") needs a name and a url`);
    const headersEnv: Record<string, string> = {};
    if (e.headersEnv !== undefined) {
      if (!e.headersEnv || typeof e.headersEnv !== "object" || Array.isArray(e.headersEnv)) throw new Error(`${at} (${e.name}): headersEnv must be an object of header name -> variable name`);
      for (const [h, envName] of Object.entries(e.headersEnv as Record<string, unknown>)) {
        if (typeof envName !== "string" || !ENV_NAME.test(envName)) throw new Error(`${at} (${e.name}): the variable for the header "${h}" is not a variable name`);
        headersEnv[h] = envName;
      }
    }
    return { agent: e.agent, name: e.name, url: e.url, headersEnv };
  });
}

/** Builds each agent's servers, with the header values from `env`. Run once at start: a missing variable or a server the rule refuses stops the start. */
export function resolveTurnMcpServers(list: TurnMcpServerConfig[], env: NodeJS.ProcessEnv, allowedHttpHosts: readonly string[]): Map<string, McpHttpServer[]> {
  const byAgent = new Map<string, { name: string; url: string; headers: Record<string, string> }[]>();
  for (const e of list) {
    const headers: Record<string, string> = {};
    for (const [h, envName] of Object.entries(e.headersEnv ?? {})) {
      const value = env[envName];
      if (!value) throw new Error(`config: turnMcpServers (agent "${e.agent}", server "${e.name}"): the variable ${envName} for the header "${h}" is not set`);
      headers[h] = value;
    }
    const servers = byAgent.get(e.agent) ?? [];
    servers.push({ name: e.name, url: e.url, headers });
    byAgent.set(e.agent, servers);
  }
  const out = new Map<string, McpHttpServer[]>();
  for (const [agent, servers] of byAgent) {
    const checked = validateMcpServers(servers, { allowedHttpHosts });
    if (!checked.ok) throw new Error(`config: turnMcpServers of agent "${agent}": ${checked.error}`);
    out.set(agent, checked.servers);
  }
  return out;
}

/** PURE: the claim payload of a turn, with its agent's servers (and the operator's http host list, so the worker applies the same rule). Others are unchanged. */
export function withTurnMcp(kind: string, payload: unknown, servers: Map<string, McpHttpServer[]> | undefined, allowedHttpHosts: readonly string[] | undefined): unknown {
  if (kind !== "turn" || !servers?.size || !payload || typeof payload !== "object") return payload;
  const p = payload as { agent?: unknown; agentId?: unknown };
  const agent = typeof p.agent === "string" ? p.agent : typeof p.agentId === "string" ? p.agentId : undefined;
  const list = agent ? servers.get(agent) : undefined;
  if (!list?.length) return payload;
  return { ...(payload as object), mcpServers: list.map((s) => ({ name: s.name, url: s.url, headers: { ...s.headers } })), ...(allowedHttpHosts?.length ? { mcpAllowedHosts: [...allowedHttpHosts] } : {}) };
}
