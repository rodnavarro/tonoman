// The runtime of one work item (docs/v2/contract.md, "Turns and notices on the worker"). The worker takes the
// built runtime (the roster's connectors and deps) ONCE when an item starts. The address the worker adopts, the
// gates, the turn and the notice then all use that one. Without it, a roster change between two of those steps
// would rebuild the connectors, and the rebuilt one would not know the address: the reply would be lost with no error.
import { AsyncLocalStorage } from "node:async_hooks";

export function makeItemScope<T>(refresh: () => Promise<T>): {
  /** The runtime of the item that is running, or a fresh look when no item is running. */
  current(): Promise<T>;
  /** Takes the runtime now and keeps it for everything `fn` does. */
  scope<R>(fn: () => Promise<R>): Promise<R>;
} {
  const store = new AsyncLocalStorage<T>();
  return {
    current: async () => store.getStore() ?? (await refresh()),
    scope: async (fn) => {
      const taken = await refresh();
      return store.run(taken, fn);
    },
  };
}
