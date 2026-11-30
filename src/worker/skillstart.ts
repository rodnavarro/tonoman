// How one run of a Skill on one item is started: the workflow id and the run input. `!skill`, the Hub's
// Run it now and a poll all start a run this way, so they dedupe against each other (same id, same run record).
import { getSkill } from "./skills/registry";
import { agendaBrief } from "./skills/agenda-brief";
import { recordingKey } from "./recordingkey";

export interface SkillRunAsk {
  agent: string;
  /** The Skill's name. */
  skill: string;
  /** Which instance of it, when it is not the first (SKILL-SEVERAL-INSTANCES). */
  instance?: string;
  item: string;
  user?: string;
  force?: boolean;
  trigger: string;
  requestedBy?: string;
}

/** PURE. Undefined when this runtime has no such Skill. */
export function skillRunStart(a: SkillRunAsk): { workflowId: string; run: Record<string, unknown> & { agent: string; skill: string } } | undefined {
  const tdef = getSkill(a.skill);
  if (!tdef) return undefined;
  // A brief is about NOW, not an item: every ask is its own run, never deduped against the last.
  const item = a.skill === agendaBrief.name ? `now-${Date.now()}` : a.item;
  // Keyed on the recording's KEY, exactly as the poll keys it, so a run of an item the poll knows under a renamed id is the same item.
  const key = recordingKey(item);
  const instance = a.instance && a.instance !== a.skill ? a.instance : undefined;
  const who = instance ? `${a.agent}~${instance}` : a.agent;
  return {
    workflowId: a.user ? `skill:${who}:${a.user}:${key}` : `skill:${who}:${key}`,
    run: {
      agent: a.agent,
      skill: a.skill,
      ...(instance ? { instance } : {}),
      itemKey: key,
      recordingId: item,
      version: tdef.version,
      notify: a.user ?? "",
      user: a.user,
      force: a.force,
      trigger: a.trigger,
      requestedBy: a.requestedBy,
    },
  };
}
