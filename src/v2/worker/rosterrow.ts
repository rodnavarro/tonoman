// The two shapes of a roster row, and which of them can take turns. One place, so the refresh (which decides when to build the turn
// runtime) and configFromRoster (which decides what it holds) cannot disagree. This file loads nothing of the v1 turn code.
import { createHash } from "node:crypto";

export interface RosterRow {
  id: string;
  /** Where the agent came from: "cloud" (the roster the Cloud link pulled) or "file" (the standalone config file). Absent is "file". */
  source?: string;
  config: Record<string, unknown>;
  /** The values of the row's `registry:` refs, which runtime-api asked Cloud for and sends with the roster (cloud/refs.ts). In memory only; never logged. */
  resolved?: { botToken?: string; appToken?: string };
}

/** The channels the worker can wire for a Cloud entry (the ones v1's `RegistryControlPlane.roster` wires). */
export const CLOUD_CHANNELS = ["slack", "teams"];

/** PURE: whether a row can take turns. A file row can when `config.config` is there (an AgentConfig); a Cloud row when its channel can be wired. */
export function canTakeTurns(row: RosterRow): boolean {
  if (!row.config || typeof row.config !== "object") return false;
  if ((row.source ?? "file") === "cloud") return CLOUD_CHANNELS.includes(String((row.config as { channel?: unknown }).channel));
  return typeof row.config.config === "object" && !!row.config.config;
}

/**
 * PURE: a short fingerprint of the registry values that came with a roster (the `resolved` of its rows), empty when there are none. A worker sends the
 * tag of the roster it holds, and runtime-api answers 304 only when the version AND the tag are the same: a token that Cloud rotated changes the tag
 * and not the version, so the worker gets the new values (cloud#422). The tag holds no value: it is a hash, cut short.
 */
export function rosterTag(rows: { id: string; resolved?: { botToken?: string; appToken?: string } }[]): string {
  const withValues = rows
    .filter((r) => r.resolved && (r.resolved.botToken || r.resolved.appToken))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((r) => [r.id, r.resolved!.botToken ?? "", r.resolved!.appToken ?? ""]);
  return withValues.length ? createHash("sha256").update(JSON.stringify(withValues)).digest("hex").slice(0, 16) : "";
}
