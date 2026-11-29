// What an agent's Skills put on a schedule, as one pure function. v1's `ensureSkillsSchedule` and
// `ensureDropSchedule` (Temporal schedules) and the v2 worker (rows of the `schedule` table) both ask it,
// so the rule - which Skills run, how often, at which times, in which zone - lives in one place.
//
// An agent has up to two timers:
//  - the agent's ONE clock, `skills:<guid>` (D-ONE-CLOCK-PER-AGENT): it fires at the recap poll's
//    interval while a meeting-recap copy is on its schedule, and at each agenda brief's times. Each
//    firing asks which copies are due;
//  - the drop watcher's timer, `drops:<guid>`: while the agent holds the grant and somebody has
//    connected a login.
import type { AgentConfig } from "../config";
import { agendaBrief, parseAgendaTimes } from "./skills/agenda-brief";
import { meetingRecap } from "./skills/meeting-recap";
import { dropWatch, dropEveryMinutes, dropChannel } from "./skills/drop-watch";

type Grant = NonNullable<AgentConfig["skills"]>[number];

/** What decides the plan. Some of it is the worker's own (the voice settings, the connected logins). */
export interface ScheduleFacts {
  /** The agent's roster name. */
  name: string;
  /** The agent as wired; absent when the agent is not in the roster. */
  agent?: { guid?: string; timezone?: string; skills?: Grant[] };
  /** The agent's voice flow: whom it tells, and how often it looks for recordings. */
  voice?: { notifyUser?: string; notifyChannel?: string; pollSeconds?: number };
  /** How many people have connected a drop-watch login. */
  dropsConnected: number;
}

export interface SkillsPlan {
  id: string;
  /** Poll for recordings each this many seconds. Absent: no recap copy is on its schedule. */
  recapEverySeconds?: number;
  /** The times of day of the agenda briefs, in `timezone`. */
  times: { hour: number; minute: number }[];
  timezone: string;
  /** The recap copies that poll, by instance name. */
  recaps: string[];
}

export interface DropsPlan {
  id: string;
  everyMinutes: number;
  version: number;
  channel: ReturnType<typeof dropChannel>;
  /** False: the Skill's schedule is switched off, and the timer waits (on-demand runs still work). */
  enabled: boolean;
  connected: number;
}

export interface SchedulePlan {
  skills: SkillsPlan | null;
  drops: DropsPlan | null;
}

/** PURE: what is to be scheduled. `null` for a timer means there is nothing for it, and it is removed. */
export function scheduleSpecs(f: ScheduleFacts): SchedulePlan {
  const a = f.agent;
  if (!a) return { skills: null, drops: null };
  const guid = a.guid ?? f.name;
  const v = f.voice;

  const recipient = v?.notifyUser ?? "";
  const reach = !!v && (!!recipient || !!v.notifyChannel);
  const grants = (a.skills ?? []).filter((t) => t.schedule_enabled !== false);
  const secs = v?.pollSeconds ?? 300;
  const recaps = reach && secs > 0 ? grants.filter((t) => t.name === meetingRecap.name) : [];
  const times = new Map<string, { hour: number; minute: number }>();
  if (reach) for (const g of grants.filter((t) => t.name === agendaBrief.name)) for (const t of parseAgendaTimes(g.config?.times)) times.set(`${t.hour}:${t.minute}`, t);
  const skills: SkillsPlan | null =
    !recaps.length && !times.size
      ? null
      : {
          id: `skills:${guid}`,
          ...(recaps.length ? { recapEverySeconds: secs } : {}),
          times: [...times.values()].map((t) => ({ hour: t.hour, minute: t.minute })),
          timezone: a.timezone || "UTC",
          recaps: recaps.map((t) => t.instance ?? t.name),
        };

  const grant = a.skills?.find((t) => t.name === dropWatch.name);
  const drops: DropsPlan | null =
    !grant || !f.dropsConnected
      ? null
      : {
          id: `drops:${guid}`,
          everyMinutes: dropEveryMinutes(grant.config?.every_minutes),
          version: dropWatch.version,
          channel: dropChannel(grant.config?.output_channel),
          enabled: grant.schedule_enabled !== false,
          connected: f.dropsConnected,
        };
  return { skills, drops };
}

const MINUTE_STEPS = [1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30];
const HOUR_STEPS = [1, 2, 3, 4, 6, 8, 12];

/**
 * PURE: a cron that fires about each `seconds`. A cron cannot say "each 7 minutes" across the hour, so the
 * interval goes UP to the next step that divides the hour (or the day). Never faster than a minute: the
 * schedule tick runs each 15 s.
 */
export function cronEvery(seconds: number): string {
  const minutes = Math.max(1, Math.ceil(seconds / 60));
  if (minutes <= 30) return `*/${MINUTE_STEPS.find((s) => s >= minutes)} * * * *`;
  const hours = Math.ceil(minutes / 60);
  if (hours > 12) return "0 0 * * *"; // more than twelve hours: once a day
  return `0 */${HOUR_STEPS.find((s) => s >= hours)} * * *`;
}

/** A row of the v2 `schedule` table, as `upsertSchedule` takes it. */
export interface ScheduleRow {
  id: string;
  agentId: string;
  poolId: string;
  skill: string;
  cron: string;
  tz: string;
  enabled?: boolean;
  input: Record<string, unknown>;
}

const two = (n: number) => String(n).padStart(2, "0");

/**
 * PURE: the v2 rows of a plan. The agent's one clock is a row on an interval and one row for each brief
 * time; each runs `skills-tick`, which asks which copies are due. The drop timer is one `drops-poll` row. (The
 * 60 s jitter of v1's drop timer is not kept: the schedule tick is 15 s.)
 */
export function scheduleRows(plan: SchedulePlan, who: { agentId: string; poolId: string }): { skills: ScheduleRow[]; drops: ScheduleRow[] } {
  const base = { agentId: who.agentId, poolId: who.poolId };
  const skills: ScheduleRow[] = [];
  const s = plan.skills;
  if (s) {
    const input = { agent: who.agentId };
    if (s.recapEverySeconds) skills.push({ ...base, id: `${s.id}:every`, skill: "skills-tick", cron: cronEvery(s.recapEverySeconds), tz: s.timezone, input });
    for (const t of s.times) skills.push({ ...base, id: `${s.id}:at:${two(t.hour)}:${two(t.minute)}`, skill: "skills-tick", cron: `${t.minute} ${t.hour} * * *`, tz: s.timezone, input });
  }
  const d = plan.drops;
  const drops: ScheduleRow[] = d
    ? [{ ...base, id: d.id, skill: "drops-poll", cron: cronEvery(d.everyMinutes * 60), tz: "UTC", enabled: d.enabled, input: { agent: who.agentId, version: d.version, channel: d.channel } }]
    : [];
  return { skills, drops };
}

/** PURE: the facts of one agent, from the worker's state. v1 and the v2 worker both use it. */
export function factsFor(
  name: string,
  cfg: { guid?: string; timezone?: string; skills?: Grant[] } | undefined,
  voice: { notifyUser?: string; notifyChannel?: string; pollSeconds?: number } | undefined,
  dropsConnected: number,
): ScheduleFacts {
  return {
    name,
    agent: cfg && { guid: cfg.guid, timezone: cfg.timezone, skills: cfg.skills },
    voice: voice && { notifyUser: voice.notifyUser, notifyChannel: voice.notifyChannel, pollSeconds: voice.pollSeconds },
    dropsConnected,
  };
}
