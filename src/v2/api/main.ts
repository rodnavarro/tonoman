// `tonoman api`: starts runtime-api. The variables are in docs/v2/contract.md,
// "Configuration of a standalone runtime":
//   DATABASE_URL (required), PORT (default 8080), TONOMAN_CONFIG (the pools and agents file),
//   TONOMAN_GATEWAY_SECRET, TONOMAN_BEDROCK_REGION, TONOMAN_BEDROCK_MODELS, TONOMAN_ANTHROPIC_API_KEY, TONOMAN_OPENAI_UPSTREAMS, TONOMAN_OPENAI_KEYS, TONOMAN_PRICES, TONOMAN_BUDGET_DEFAULT,
//   TONOMAN_BUDGET_STATUS,
//   TONOMAN_DEFAULT_MODEL, and the token variables the config file names.
// It runs the migrations, applies the config, then listens. It stops on SIGTERM or SIGINT.
import { openPool } from "../db/pool";
import { migrate } from "../db/migrations";
import { createGateway } from "../gateway/gateway";
import { parseKeys, parseUpstreams } from "../gateway/openai";
import { parsePrices } from "../gateway/prices";
import { makeBudgetGuard, parseAgentBudgets, parseBudget, withAgentBudgets } from "../gateway/budget";
import { budgetOfAgent, purgeOldCalls, recordCalls, spentSince, whoOfWork } from "../gateway/calls";
import { routeOfWork } from "../gateway/route";
import { createApi } from "./server";
import { VaultIndex } from "../cloud/vaultindex";
import { parseAllowedHosts } from "../mcpservers";
import { applyConfig, readConfig } from "./config";
import { resolveTurnMcpServers, turnMcpCallerIdentity, turnMcpOnlyAgents } from "./turnmcp";
import { CloudLogins } from "../cloud/logins";
import { createJobRoutes, dropEndedJobSecrets, expireJobContent, parseTraceUrlTemplate, purgeOldJobs } from "../jobs/routes";
import { createRunRoutes } from "../runs/routes";
import { startScheduleTick } from "../queue/schedules";
import { startSlackInbound } from "../channels/inbound";
import { startCloudLink, enrolPools } from "../cloud/link";
import { TurnKeys } from "../cloud/turnkeys";
import { CloudClient } from "../cloud/client";
import { TurnEnds } from "../cloud/turnend";
import { RegistryRefs } from "../cloud/refs";

/** The port runtime-api listens on. A blank `PORT` is not set: `Number("")` is 0, which would mean a random port that nothing knows. A value that is not a port stops the start. */
export function listenPort(env: NodeJS.ProcessEnv): number {
  const raw = (env.PORT ?? "").trim();
  if (raw === "") return 8080;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`PORT must be a port number from 1 to 65535, not "${raw}"`);
  return n;
}

/** The address runtime-api listens on: `TONOMAN_API_HOST`, and every interface when it is not set or blank (as it always was: the image listens inside its own network). A machine that is on a LAN sets it, for example to 127.0.0.1. A value that is not an address stops the start. */
export function listenHost(env: NodeJS.ProcessEnv): string {
  const raw = (env.TONOMAN_API_HOST ?? "").trim();
  if (raw === "") return "0.0.0.0";
  if (raw.length > 253 || !/^[A-Za-z0-9.:_-]+$/.test(raw)) throw new Error(`TONOMAN_API_HOST must be an address (an IP or a host name), not "${raw.slice(0, 40)}"`);
  return raw;
}

export async function runApi(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const url = env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  const port = listenPort(env);
  const host = listenHost(env);
  const db = openPool(url);
  const ran = await migrate(db);
  if (ran.length) process.stdout.write(`migrations run: ${ran.join(", ")}\n`);
  if (env.TONOMAN_CONFIG) await applyConfig(db, await readConfig(env.TONOMAN_CONFIG), env, env.TONOMAN_DEFAULT_MODEL);

  const secret = env.TONOMAN_GATEWAY_SECRET;
  const wantsGateway = !!(env.TONOMAN_BEDROCK_REGION || env.TONOMAN_ANTHROPIC_API_KEY || env.TONOMAN_OPENAI_UPSTREAMS);
  if (wantsGateway && !secret) throw new Error("TONOMAN_GATEWAY_SECRET is not set, and the inference gateway is on");
  // The `registry:` refs of the channel tokens of Cloud agents (a Slack app made in the Hub): the values come from Cloud and ride with the roster.
  const registryRefs = env.TONOMAN_CLOUD_URL ? new RegistryRefs(db, { sealKey: env.TONOMAN_SEAL_KEY, cloudUrl: env.TONOMAN_CLOUD_URL, log: (l) => process.stderr.write(`${l}
`) }) : undefined;
  let gateway;
  if (secret && wantsGateway) {
    const bedrock = env.TONOMAN_BEDROCK_REGION
      ? {
          region: env.TONOMAN_BEDROCK_REGION,
          // Loaded only when Bedrock is on. The credentials come from the default AWS chain.
          credentials: (await import("@aws-sdk/credential-providers")).fromNodeProviderChain(),
          allowModels: (env.TONOMAN_BEDROCK_MODELS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
        }
      : undefined;
    const anthropic = env.TONOMAN_ANTHROPIC_API_KEY ? { apiKey: env.TONOMAN_ANTHROPIC_API_KEY } : undefined;
    // Model servers (whisper, Ollama). A bad config stops the start, so it is never half on.
    const openai = env.TONOMAN_OPENAI_UPSTREAMS
      ? {
          upstreams: parseUpstreams(env.TONOMAN_OPENAI_UPSTREAMS),
          keys: env.TONOMAN_OPENAI_KEYS ? parseKeys(env.TONOMAN_OPENAI_KEYS) : undefined,
          maxBody: env.TONOMAN_OPENAI_MAX_BODY ? Number(env.TONOMAN_OPENAI_MAX_BODY) : undefined,
          maxJson: env.TONOMAN_OPENAI_MAX_JSON ? Number(env.TONOMAN_OPENAI_MAX_JSON) : undefined,
          tokenUpstreams: env.TONOMAN_OPENAI_TOKEN_UPSTREAMS ? env.TONOMAN_OPENAI_TOKEN_UPSTREAMS.split(",").map((x) => x.trim()).filter(Boolean) : undefined,
        }
      : undefined;
    // Budgets: the limits are in the config of each agent and in TONOMAN_BUDGET_DEFAULT (JSON, the same shape). Soft limits (gateway/budget.ts).
    const defaultBudget = env.TONOMAN_BUDGET_DEFAULT ? parseBudget(JSON.parse(env.TONOMAN_BUDGET_DEFAULT), "TONOMAN_BUDGET_DEFAULT") : undefined;
    // The budget of named agents only (a test agent): `TONOMAN_AGENT_BUDGETS` = {"<agent id>": a budget}. It adds no default for any other agent.
    const agentBudgets = parseAgentBudgets(env.TONOMAN_AGENT_BUDGETS, "TONOMAN_AGENT_BUDGETS");
    const guard = makeBudgetGuard({ budgetOf: withAgentBudgets(budgetOfAgent(db), agentBudgets), spent: spentSince(db), defaultBudget });
    const budgetStatus = env.TONOMAN_BUDGET_STATUS ? Number(env.TONOMAN_BUDGET_STATUS) : undefined;
    if (budgetStatus !== undefined && !(Number.isInteger(budgetStatus) && budgetStatus >= 400 && budgetStatus <= 599)) throw new Error("TONOMAN_BUDGET_STATUS must be an HTTP status from 400 to 599");
    gateway = createGateway({ secret, bedrock, anthropic, openai, record: recordCalls(db), whoOf: whoOfWork(db), routeOf: routeOfWork(db, registryRefs), guard, budgetStatus, prices: parsePrices(env.TONOMAN_PRICES), log: (l) => process.stderr.write(`${l}\n`) });
  }


  // Turn tokens: with a turn key and Cloud's address, a turn and a skill run carry a token for Cloud's API. The key and Cloud's pool id come from the enrolment answer (cloud/turnkeys.ts);
  // `TONOMAN_TURN_KEY` serves a pool with no stored key (a local stack, or one enrolled before the key was stored).
  const turnKey = env.TONOMAN_TURN_KEY || undefined;
  if (turnKey && !/^[0-9a-f]{64}$/.test(turnKey)) throw new Error("TONOMAN_TURN_KEY must be 64 lowercase hex characters");
  const turnEnds = env.TONOMAN_CLOUD_URL ? new TurnEnds(db, { sealKey: env.TONOMAN_SEAL_KEY, cloudUrl: env.TONOMAN_CLOUD_URL, log: (l) => process.stderr.write(`${l}
`) }) : undefined;
  const mcpAllowedHosts = parseAllowedHosts(env.TONOMAN_JOB_MCP_ALLOWED_HOSTS); // a bad value stops the start, naming the setting
  // The MCP servers of agents' turns, with their header values from the environment: a missing variable or a refused server stops the start (turnmcp.ts).
  const turnMcpList = env.TONOMAN_CONFIG ? ((await readConfig(env.TONOMAN_CONFIG)).turnMcpServers ?? []) : [];
  const turnMcpServers = env.TONOMAN_CONFIG ? resolveTurnMcpServers(turnMcpList, env, mcpAllowedHosts) : undefined;
  const turnMcpOnly = turnMcpOnlyAgents(turnMcpList);
  const turnMcpCaller = turnMcpCallerIdentity(turnMcpList);
  const vaultIndex = env.TONOMAN_CLOUD_URL ? new VaultIndex(db, { sealKey: env.TONOMAN_SEAL_KEY, cloudUrl: env.TONOMAN_CLOUD_URL, log: (l) => process.stderr.write(`${l}\n`) }) : undefined;
  const srv = createApi({ db, vaultIndex, mcpAllowedHosts, turnMcpServers, turnMcpOnly, turnMcpCallerIdentity: turnMcpCaller, logins: env.TONOMAN_CLOUD_URL ? new CloudLogins(db, { sealKey: env.TONOMAN_SEAL_KEY, cloudUrl: env.TONOMAN_CLOUD_URL }) : undefined, gateway, gatewaySecret: secret, sealKey: env.TONOMAN_SEAL_KEY, turnKey, turnKeys: new TurnKeys(db, { sealKey: env.TONOMAN_SEAL_KEY, log: (l) => process.stderr.write(`${l}
`) }), cloudApiUrl: env.TONOMAN_CLOUD_URL || undefined, turnEnds, registryRefs, defaultModel: env.TONOMAN_DEFAULT_MODEL || undefined, extraRoutes: [createJobRoutes(db, { traceUrlTemplate: parseTraceUrlTemplate(env.TONOMAN_TRACE_URL_TEMPLATE), sealKey: env.TONOMAN_SEAL_KEY, mcpAllowedHosts }), createRunRoutes(db)] });
  // Jobs and their results are kept for 7 days.
  const purge = () => void Promise.all([dropEndedJobSecrets(db), expireJobContent(db), purgeOldJobs(db), purgeOldCalls(db)]).catch((e) => process.stderr.write(`purge failed: ${e}\n`));
  purge();
  const purgeTimer = setInterval(purge, 3600_000);
  purgeTimer.unref();
  // Each instance ticks. Two instances never make the same run (SKIP LOCKED).
  startScheduleTick(db, (l) => process.stderr.write(`${l}
`));
  // Hop 2: with TONOMAN_CLOUD_URL set, each pool that holds a Cloud credential pulls from Cloud.
  // The runtime opens every connection. It needs no inbound port for this.
  let stopLink = () => {};
  const cloudUrl = env.TONOMAN_CLOUD_URL;
  if (cloudUrl) {
    const version = env.TONOMAN_VERSION ?? "dev";
    const log = (l: string) => process.stderr.write(`${l}\n`);
    if (env.TONOMAN_CONFIG) await enrolPools(db, cloudUrl, (await readConfig(env.TONOMAN_CONFIG)).pools, env, version).catch((e) => log(`cloud enrol: ${e}`));
    stopLink = await startCloudLink(db, { sealKey: env.TONOMAN_SEAL_KEY, version, log }, (cred) => new CloudClient(cloudUrl, cred));
  }
  // The Slack sockets. Under an advisory lock, one instance reads each agent's socket.
  const slack = startSlackInbound(db, { env, refs: registryRefs, log: (l) => process.stderr.write(`${l}
`) });
  await new Promise<void>((r) => srv.listen(port, host, r));
  process.stdout.write(`runtime-api listening on ${host}:${port}\n`);
  const stop = () => {
    stopLink();
    void slack.stop();
    srv.closeAllConnections();
    srv.close(() => void db.end().then(() => process.exit(0)));
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}
