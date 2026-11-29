// The conversation key in the queue (docs/v2/contract.md, "Channels"). Slack makes one key for a channel
// (team and channel id), so every bot in the channel would get the same key, and the queue's one row for that
// key would belong to the wrong agent. In the queue, a Slack key has the agent's id in front. The channel
// itself never sees that prefix: the worker takes it off before the turn, the gates and the notice.
// Teams ids are per bot, and a Hub key already holds the agent, so they stay as they are.

/** The key the queue holds for a conversation that a channel named `conversation`. */
export function queueConversation(channel: string, agent: string, conversation: string): string {
  return channel === "slack" ? `${agent}:${conversation}` : conversation;
}

/** The key the channel knows: the queue's key without the agent's prefix. */
export function channelConversation(channel: string, agent: string, conversation: string): string {
  const prefix = `${agent}:`;
  return channel === "slack" && conversation.startsWith(prefix) ? conversation.slice(prefix.length) : conversation;
}
