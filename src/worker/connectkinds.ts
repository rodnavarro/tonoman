// The connectors one agent offers in `!connect`, `!disconnect`, `!help` and `!connections`: the ones it may use, never the whole list.
//
// One fixed list for every agent showed people connectors that the agent in front of them has nothing to do with, the names of other
// customers' systems among them. What an agent may connect follows from what it is: its own sign-in when it answers on a seat, and what
// its skills and flows need (each skill's manifest says, in `requires`). An agent with none of those offers nothing but its sign-in.
import type { AgentConfig } from "../config";
import { CONNECT_KINDS } from "./commands";
import { voiceSettings } from "./flowcfg";
import type { SkillManifest } from "./skills/contract";
import { agendaBrief } from "./skills/agenda-brief";
import { dropWatch } from "./skills/drop-watch";
import { meetingRecap } from "./skills/meeting-recap";
import { receipts } from "./skills/receipts";

/** The skills the worker knows, by name. */
const MANIFESTS: Readonly<Record<string, SkillManifest>> = Object.fromEntries([agendaBrief, dropWatch, meetingRecap, receipts].map((m) => [m.name, m]));

/** A skill's `calendar` is any of these: the person picks which. */
const CALENDARS = ["google", "outlook", "ics"];

export type ConnectShape = Pick<AgentConfig, "inference_route" | "inference_provider" | "skills" | "flows">;

/** PURE: the connectors this agent may connect, in the order (and vocabulary) of CONNECT_KINDS. */
export function connectKindsOf(cfg: ConnectShape, manifests: Readonly<Record<string, SkillManifest>> = MANIFESTS): string[] {
  const want = new Set<string>();
  const needs = (kind: string): void => {
    if (kind === "calendar") for (const c of CALENDARS) want.add(c);
    else want.add(kind);
  };
  // Its own sign-in only when it answers on a seat (a Claude or Codex login). On Bedrock, a key or an endpoint there is none to make.
  if ((cfg.inference_route ?? "seat") === "seat") want.add(cfg.inference_provider === "codex" ? "codex" : "claude");
  for (const s of cfg.skills ?? []) for (const r of manifests[s.name]?.requires ?? []) needs(r.kind);
  // The voice flow listens to a recorder and looks up the meeting in a calendar. Whether it runs is the worker's own answer (voiceSettings,
  // flowcfg.ts): ON with no rows at all, off only when its `enabled` row says "false". One source of truth, so `!connect plaud` is offered
  // exactly when the flow that needs it runs.
  if (voiceSettings(cfg.flows?.voice ?? {}, {}).enabled) {
    needs("plaud");
    needs("calendar");
  }
  return CONNECT_KINDS.filter((k) => want.has(k));
}
