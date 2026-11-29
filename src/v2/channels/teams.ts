// The Teams relay, inbound half (docs/v2/contract.md, Seam 3). Cloud receives the Bot Framework
// webhook, checks its token and queues the raw activity as a `teams` item. runtime-api turns the
// activity into a queued message here, and saves the conversation reference with the conversation.
// The worker later adopts that reference, so its `TeamsConnector` can reply (and edit its trace card).
import { convRefOf, slashToBang, stripMentions, type ConvRef, type TeamsActivity } from "../../connector/teams";
import { KNOWN } from "../../worker/commands";

export interface TeamsMessage {
  /** The Bot Framework conversation id: the v1 conversation key of a Teams chat. */
  conversationId: string;
  /** The sender's Entra id (v1's `speakerById`), or the Teams id when there is none. */
  userId: string;
  text: string;
  channelRef: ConvRef;
}

/** `/new` (and `/stop`, which is not in the list) are the queue's own commands. They stay as typed, so the queue can see them. */
const COMMANDS = KNOWN.filter((c) => c !== "new");

/**
 * PURE: the message in a Bot Framework activity, or null for an activity that is not a message
 * (typing, conversationUpdate) or has no address to reply to. Same text rules as v1's `normalize`.
 * Not done here: the roster check and attachments. They need the bot's secret, which runtime-api does not hold.
 */
export function teamsInbound(activity: TeamsActivity, tenantId = ""): TeamsMessage | null {
  if (activity?.type !== "message") return null;
  const ref = convRefOf(activity, tenantId);
  if (!ref) return null;
  return {
    conversationId: ref.conversationId,
    userId: ref.fromAad || ref.fromId,
    text: slashToBang(stripMentions(activity.text || ""), COMMANDS),
    channelRef: ref,
  };
}
