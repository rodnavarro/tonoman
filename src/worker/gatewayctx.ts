// The gateway of the work item that is running (a v2 worker): the runtime's address and the item's gateway token. A provider whose url is `gateway:<name>` (inference.ts) reads it, so the worker
// holds no key for a model server: the runtime's gateway has the upstream's key, counts the call and applies its rules. Outside a work item there is none.
import { AsyncLocalStorage } from "node:async_hooks";

export interface Gateway {
  /** The runtime's address, for example `http://tonoman-runtime-api:8080`. */
  api: string;
  /** The gateway token of this work item. */
  token: string;
}

const store = new AsyncLocalStorage<Gateway>();

/** Runs `fn` with `g` as the gateway of the work item. With no gateway (`undefined`) it runs `fn` as it is. */
export function withGateway<T>(g: Gateway | undefined, fn: () => Promise<T>): Promise<T> {
  return g ? store.run(g, fn) : fn();
}

export function currentGateway(): Gateway | undefined {
  return store.getStore();
}
