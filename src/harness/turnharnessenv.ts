// The harness settings of ONE turn, given by name (docs/v2/contract.md, "What the worker gives the harness").
//
// A Runner has `harnessEnv` for settings that are the same for every run. A v2 turn needs settings of its own: the
// gateway token belongs to one work item. The worker sets them here, around the turn, and `Runner.running` reads them.
// v1 never sets them, so v1's harness environment does not change. This file holds no Temporal and no harness code, so
// the agent runtime can import it.
import { AsyncLocalStorage } from "node:async_hooks";

const store = new AsyncLocalStorage<Record<string, string>>();

/** Runs `fn` with `env` as the harness settings of the turn. An empty or missing `env` changes nothing. */
export function withHarnessEnv<T>(env: Record<string, string> | undefined, fn: () => Promise<T>): Promise<T> {
  return env && Object.keys(env).length ? store.run(env, fn) : fn();
}

/** The harness settings of the turn that is running, if the v2 worker gave any. */
export function currentHarnessEnv(): Record<string, string> | undefined {
  return store.getStore();
}

/** The AWS settings that hold a credential. */
const AWS_SECRET_NAMES = /^(AWS_ACCESS_KEY_ID|AWS_SECRET_ACCESS_KEY|AWS_SESSION_TOKEN|AWS_BEARER_TOKEN_BEDROCK|AWS_PROFILE|AWS_WEB_IDENTITY_TOKEN_FILE|AWS_ROLE_ARN|AWS_CONTAINER_CREDENTIALS_.*|AWS_SHARED_CREDENTIALS_FILE)$/;

/** Removes AWS credentials from `env`. Returns the names it removed. The v2 worker calls it on its own environment at start, and
 *  the Runner calls it on the environment of every harness run that reaches the model through the gateway. */
export function dropAwsCredentials(env: NodeJS.ProcessEnv): string[] {
  const gone = Object.keys(env).filter((k) => AWS_SECRET_NAMES.test(k));
  for (const k of gone) delete env[k];
  return gone;
}

/** Whether these harness settings send the run through runtime-api's gateway (the gateway holds the credential, the harness never does). */
export function usesGateway(given: Record<string, string>): boolean {
  return !!(given.ANTHROPIC_BEDROCK_BASE_URL || given.ANTHROPIC_BASE_URL);
}
