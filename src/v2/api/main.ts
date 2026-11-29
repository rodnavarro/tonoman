// `tonoman api`: starts runtime-api. The variables are in docs/v2/contract.md,
// "Configuration of a standalone runtime":
//   DATABASE_URL (required), PORT (default 8080), TONOMAN_CONFIG (the pools and agents file),
//   TONOMAN_GATEWAY_SECRET, TONOMAN_BEDROCK_REGION, TONOMAN_BEDROCK_MODELS, TONOMAN_ANTHROPIC_API_KEY,
//   TONOMAN_DEFAULT_MODEL, and the token variables the config file names.
// It runs the migrations, applies the config, then listens. It stops on SIGTERM or SIGINT.
import { openPool } from "../db/pool";
import { migrate } from "../db/migrations";
import { createGateway } from "../gateway/gateway";
import { createApi } from "./server";
import { applyConfig, readConfig } from "./config";
import { createJobRoutes, purgeOldJobs } from "../jobs/routes";
import { createRunRoutes } from "../runs/routes";
import { startScheduleTick } from "../queue/schedules";

export async function runApi(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const url = env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  const port = Number(env.PORT ?? 8080);
  const db = openPool(url);
  const ran = await migrate(db);
  if (ran.length) process.stdout.write(`migrations run: ${ran.join(", ")}\n`);
  if (env.TONOMAN_CONFIG) await applyConfig(db, await readConfig(env.TONOMAN_CONFIG), env, env.TONOMAN_DEFAULT_MODEL);

  const secret = env.TONOMAN_GATEWAY_SECRET;
  const wantsGateway = !!(env.TONOMAN_BEDROCK_REGION || env.TONOMAN_ANTHROPIC_API_KEY);
  if (wantsGateway && !secret) throw new Error("TONOMAN_GATEWAY_SECRET is not set, and the inference gateway is on");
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
    gateway = createGateway({ secret, bedrock, anthropic });
  }

  const srv = createApi({ db, gateway, gatewaySecret: secret, extraRoutes: [createJobRoutes(db), createRunRoutes(db)] });
  // Jobs and their results are kept for 7 days.
  const purge = () => void purgeOldJobs(db).catch((e) => process.stderr.write(`purge failed: ${e}\n`));
  purge();
  const purgeTimer = setInterval(purge, 3600_000);
  purgeTimer.unref();
  // Each instance ticks. Two instances never make the same run (SKIP LOCKED).
  startScheduleTick(db, (l) => process.stderr.write(`${l}
`));
  await new Promise<void>((r) => srv.listen(port, "0.0.0.0", r));
  process.stdout.write(`runtime-api listening on ${port}\n`);
  const stop = () => {
    srv.closeAllConnections();
    srv.close(() => void db.end().then(() => process.exit(0)));
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}
