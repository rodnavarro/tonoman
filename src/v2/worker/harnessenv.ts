// What the worker gives the harness (docs/v2/contract.md, "What the worker gives the harness").
// The harness reaches the model only through runtime-api's gateway, with the work item's gateway
// token. It never gets an AWS credential, a database URL or a pool token.

/** `subscription`: the harness uses the Claude login in its own home, as v1 does. The gateway is not used. */
export type Inference = "bedrock" | "anthropic" | "subscription";

export interface HarnessEnvInput {
  inference: Inference;
  /** runtime-api, for example `http://tonoman-runtime-api:8080` */
  apiUrl: string;
  gatewayToken?: string;
  model?: string;
  /** `subscription` only: the long-lived login token, when the worker has one. */
  oauthToken?: string;
}

/** PURE: the settings the harness is given on top of the worker's allowlisted environment. */
export function harnessEnvFor(i: HarnessEnvInput): Record<string, string> {
  const api = i.apiUrl.replace(/\/+$/, "");
  const model: Record<string, string> = i.model ? { ANTHROPIC_MODEL: i.model } : {};
  if (i.inference === "subscription") return { ...model, ...(i.oauthToken ? { CLAUDE_CODE_OAUTH_TOKEN: i.oauthToken } : {}) };
  if (!i.gatewayToken) throw new Error("a gateway token is needed");
  const common: Record<string, string> = { ANTHROPIC_CUSTOM_HEADERS: `x-tonoman-gateway-token: ${i.gatewayToken}`, ...model };
  if (i.inference === "bedrock") {
    return {
      ...common,
      CLAUDE_CODE_USE_BEDROCK: "1",
      CLAUDE_CODE_SKIP_BEDROCK_AUTH: "1",
      ANTHROPIC_BEDROCK_BASE_URL: `${api}/v1/llm/bedrock`,
      // Any value works: the gateway signs for its own region.
      AWS_REGION: "us-east-1",
    };
  }
  return { ...common, ANTHROPIC_BASE_URL: `${api}/v1/llm/anthropic`, ANTHROPIC_API_KEY: "unused" };
}

/**
 * Whether the gateway also stands in for the login gate: with `TONOMAN_INFERENCE` on a gateway AND `TONOMAN_GATEWAY_SERVES_LOGINS=1`,
 * the agents the registry marks per-user (or not signed in) run without asking anyone to log in. It is OFF by default, because it is a
 * billing decision for the operator: those agents then use the platform's gateway credential, not the person's own login.
 */
export function gatewayServesLogins(inference: Inference, env: NodeJS.ProcessEnv): boolean {
  return inference !== "subscription" && env.TONOMAN_GATEWAY_SERVES_LOGINS === "1";
}

/** The AWS settings that hold a credential. The worker removes them from its own environment at start. */
const AWS_SECRET_NAMES = /^(AWS_ACCESS_KEY_ID|AWS_SECRET_ACCESS_KEY|AWS_SESSION_TOKEN|AWS_BEARER_TOKEN_BEDROCK|AWS_PROFILE|AWS_WEB_IDENTITY_TOKEN_FILE|AWS_ROLE_ARN|AWS_CONTAINER_CREDENTIALS_.*|AWS_SHARED_CREDENTIALS_FILE)$/;

/** Removes AWS credentials from `env`. Returns the names it removed. */
export function dropAwsCredentials(env: NodeJS.ProcessEnv): string[] {
  const gone = Object.keys(env).filter((k) => AWS_SECRET_NAMES.test(k));
  for (const k of gone) delete env[k];
  return gone;
}
