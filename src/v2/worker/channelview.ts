// The connector that answers a conversation (docs/v2/contract.md, "Channels"). `wire()` gives an agent the
// connector of the agent's own channel. But an agent in Slack can also be talked to in the Hub, so the reply
// goes by the CONVERSATION's channel, which the work item carries. The turn, the gates and the notices all look
// the agent up in `wired`, so this view of `wired` swaps the connector there, for the item that is running.
import { AsyncLocalStorage } from "node:async_hooks";
import type { Connector } from "../../core/contracts";
import type { Wired } from "../../worker/worker";

/**
 * A `Map` that answers `get(agent)` with the agent's `Wired` and the connector of the running item's channel.
 * `extra` holds the connectors that every agent can use (the Hub). The agent's own connector serves its own channel.
 * For any other channel it keeps its own connector, as it did before.
 */
export function channelView(wired: Map<string, Wired>, extra: Record<string, Connector>, channelOf: () => string | undefined): Map<string, Wired> {
  const view = new Map(wired);
  view.get = (agent: string) => {
    const w = Map.prototype.get.call(wired, agent) as Wired | undefined;
    const channel = channelOf();
    const conn = channel && channel !== w?.conn.name() ? extra[channel] : undefined;
    return w && conn ? { ...w, conn } : w;
  };
  return view;
}

/**
 * The channel of the running work item, and the view that follows it. `itemScope` is the runtime's scope of one
 * item (itemscope.ts). `scope(channel, fn)` runs `fn` in it, with `channel` as the item's channel. `view(own, extra)`
 * is the `channelView` that reads it. This is the whole link between the item's channel and the connector.
 */
export function makeChannelScope(itemScope: <R>(fn: () => Promise<R>) => Promise<R>): {
  view(own: Map<string, Wired>, extra: Record<string, Connector>): Map<string, Wired>;
  scope<R>(channel: string, fn: () => Promise<R>): Promise<R>;
  /** The channel of the running item, or nothing outside an item. */
  channel(): string | undefined;
} {
  const store = new AsyncLocalStorage<string>();
  return {
    view: (own, extra) => channelView(own, extra, () => store.getStore()),
    scope: (channel, fn) => itemScope(() => store.run(channel, fn)),
    channel: () => store.getStore(),
  };
}
