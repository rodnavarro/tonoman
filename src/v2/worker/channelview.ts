// The connector that answers a conversation (docs/v2/contract.md, "Channels"). `wire()` gives an agent the
// connector of the agent's own channel. But an agent in Slack can also be talked to in the Hub, so the reply
// goes by the CONVERSATION's channel, which the work item carries. The turn, the gates and the notices all look
// the agent up in `wired`, so this view of `wired` swaps the connector there, for the item that is running.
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
