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
