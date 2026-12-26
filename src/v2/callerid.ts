// The caller identity of a turn, for the turn MCP servers that ask for it (`callerIdentity: true` in `turnMcpServers`; Cloud #574).
// PURE. The runtime builds these headers for each turn from what the channel verified. The model never sets, sees or changes them.
//
//   X-Tonoman-Caller-Oid      the person's Entra object id (a GUID). Only when the message of THIS turn came through Teams (the channel of the message, not of the
//                             conversation: a Hub message in a Teams conversation has no oid), the user is a real Entra id (never the Teams fallback id `29:...`),
//                             and a valid tenant id goes with it.
//   X-Tonoman-Caller-Tid      the Entra tenant id of the conversation. Always with the oid, never without it.
//   X-Tonoman-Caller-Channel  `teams`, `hub`, `slack` or `job`: the channel of the message of this turn.
//
// There is no email header: the server keys by the oid alone (review on the card). Fail closed: the oid and the tid go together or not at all.
// A value that fails its check is left out; it is never sent as it is.

/** Every header of this family. The operator may not set one (it is refused at start), and a claim's copy is dropped before the runtime's own is added. */
export const CALLER_HEADER_PREFIX = "x-tonoman-caller-";

export const isCallerHeader = (name: string): boolean => name.toLowerCase().startsWith(CALLER_HEADER_PREFIX);

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CHANNELS = new Set(["teams", "hub", "slack", "job"]);

export interface CallerInput {
  /** The channel of the message of this turn (not of the conversation). */
  channel?: unknown;
  /** The person on the channel, as the claim has it: an Entra id on Teams when Teams gave one, else another id. */
  user?: unknown;
  /** The Entra tenant of the Teams conversation. */
  tenant?: unknown;
}

/** The headers of one turn. Empty values are never in the answer. */
export function callerHeaders(i: CallerInput): Record<string, string> {
  const out: Record<string, string> = {};
  const channel = typeof i.channel === "string" ? i.channel.toLowerCase() : "";
  if (CHANNELS.has(channel)) out["X-Tonoman-Caller-Channel"] = channel;
  // Only Teams gives an Entra id. A Hub or Slack user id can look like a GUID and is not one.
  // Both or neither: with no valid tenant there is no oid, so a server that forgets the tenant check still cannot see an oid with no tenant.
  if (channel === "teams" && typeof i.user === "string" && GUID.test(i.user) && typeof i.tenant === "string" && GUID.test(i.tenant)) {
    out["X-Tonoman-Caller-Oid"] = i.user.toLowerCase();
    out["X-Tonoman-Caller-Tid"] = i.tenant.toLowerCase();
  }
  return out;
}

/** The headers without any of this family. */
export function withoutCallerHeaders(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).filter(([h]) => !isCallerHeader(h)));
}
