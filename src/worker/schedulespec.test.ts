// What v1's ensureSkillsSchedule and ensureDropSchedule decided, before that decision became one pure
// function (`scheduleSpecs`). `oldSkills` and `oldDrops` are the lines of `run()` as they were, pasted
// here as the oracle. The new function must agree with them on every input of a grid, and the v1
// adapters build their Temporal specs from its answer.
import { describe, it, expect } from "vitest";
import { agendaBrief, parseAgendaTimes } from "./skills/agenda-brief";
import { meetingRecap } from "./skills/meeting-recap";
import { dropWatch, dropEveryMinutes, dropChannel } from "./skills/drop-watch";
import { ScheduleOverlapPolicy } from "@temporalio/client";
import { scheduleSpecs, scheduleRows, cronEvery, type ScheduleFacts } from "./schedulespec";
import { skillsTemporalSchedule, dropsTemporalSchedule } from "./worker";
import { skillsTickWorkflow, dropsPollWorkflow } from "./workflows";

type Grant = NonNullable<ScheduleFacts["agent"]>["skills"] extends (infer G)[] | undefined ? G : never;
type Voice = ScheduleFacts["voice"];

// ---- the oracle: the old lines, as they were -----------------------------------------------------------
function oldSkills(a: { timezone?: string; skills?: Grant[] } | undefined, v: Voice) {
  const recipient = v?.notifyUser ?? "";
  const reach = !!v && (!!recipient || !!v.notifyChannel);
  const grants = (a?.skills ?? []).filter((t) => t.schedule_enabled !== false);
  const secs = v?.pollSeconds ?? 300;
  const recaps = reach && secs > 0 ? grants.filter((t) => t.name === meetingRecap.name) : [];
  const times = new Map<string, { hour: number; minute: number }>();
  if (reach) for (const g of grants.filter((t) => t.name === agendaBrief.name)) for (const t of parseAgendaTimes(g.config?.times)) times.set(`${t.hour}:${t.minute}`, t);
  if (!a || (!recaps.length && !times.size)) return null;
  const timezone = a.timezone || "UTC";
  return {
    spec: {
      ...(recaps.length ? { intervals: [{ every: `${secs} seconds` }] } : {}),
      ...(times.size ? { calendars: [...times.values()].map((t) => ({ hour: t.hour, minute: t.minute })) } : {}),
      timezone,
    },
    recaps: recaps.map((t) => t.instance ?? t.name),
  };
}
function oldDrops(a: { skills?: Grant[] } | undefined, connected: number) {
  const grant = a?.skills?.find((t) => t.name === dropWatch.name);
  if (!a || !grant || !connected) return null;
  return {
    minutes: dropEveryMinutes(grant.config?.every_minutes),
    version: dropWatch.version,
    channel: dropChannel(grant.config?.output_channel),
    enabled: grant.schedule_enabled !== false,
  };
}
// The whole Temporal schedule the old code built: id, spec, action (with its arguments) and policies.
function oldTemporalSkills(a: { guid?: string; timezone?: string; skills?: Grant[] } | undefined, v: Voice, name: string, taskQueue: string) {
  const o = oldSkills(a, v);
  if (!o || !a) return null;
  const secs = v?.pollSeconds ?? 300;
  return {
    scheduleId: `skills:${a.guid ?? name}`,
    spec: o.spec,
    action: { type: "startWorkflow", workflowType: skillsTickWorkflow, taskQueue, args: [{ agent: name }] },
    policies: { overlap: ScheduleOverlapPolicy.SKIP, catchupWindow: "30 minutes" },
    secs,
  };
}
function oldTemporalDrops(a: { guid?: string; skills?: Grant[] } | undefined, connected: number, name: string, taskQueue: string) {
  const grant = a?.skills?.find((t) => t.name === dropWatch.name);
  if (!a || !grant || !connected) return null;
  const minutes = dropEveryMinutes(grant.config?.every_minutes);
  return {
    scheduleId: `drops:${a.guid ?? name}`,
    spec: { intervals: [{ every: `${minutes} minutes` }], jitter: "60 seconds" },
    action: { type: "startWorkflow", workflowType: dropsPollWorkflow, taskQueue, args: [{ agent: name, version: dropWatch.version, channel: dropChannel(grant.config?.output_channel) }] },
    policies: { overlap: ScheduleOverlapPolicy.SKIP, catchupWindow: "1 minute" },
  };
}
// ---------------------------------------------------------------------------------------------------------

const recap = (o: Partial<Grant> = {}): Grant => ({ name: meetingRecap.name, ...o }) as Grant;
const brief = (times: unknown, o: Partial<Grant> = {}): Grant => ({ name: agendaBrief.name, config: { times }, ...o }) as Grant;
const drop = (o: Partial<Grant> & { config?: Record<string, unknown> } = {}): Grant => ({ name: dropWatch.name, ...o }) as Grant;

const grantSets: [string, Grant[]][] = [
  ["none", []],
  ["a recap", [recap()]],
  ["a recap and a copy", [recap(), recap({ instance: "meeting-recap-2" })]],
  ["a recap that is switched off", [recap({ schedule_enabled: false })]],
  ["a brief", [brief("09:00")]],
  ["two briefs, one repeated time", [brief("09:00, 14:30"), brief("14:30", { instance: "agenda-2" })]],
  ["a brief with times nobody can read", [brief("soon")]],
  ["a recap and a brief", [recap(), brief("08:15")]],
  ["a drop watch", [drop()]],
  ["a drop watch every 10 minutes into a channel", [drop({ config: { every_minutes: 10, output_channel: "C123" } })]],
  ["a drop watch that is switched off", [drop({ schedule_enabled: false })]],
  ["everything", [recap(), brief("07:00,17:00"), drop({ config: { every_minutes: 3 } })]],
];
const voices: [string, Voice][] = [
  ["no voice", undefined],
  ["a voice with no one to tell", {}],
  ["a person to tell", { notifyUser: "U1" }],
  ["a channel to tell", { notifyChannel: "C1" }],
  ["a person, polling each 60 s", { notifyUser: "U1", pollSeconds: 60 }],
  ["a person, polling off", { notifyUser: "U1", pollSeconds: 0 }],
];
const agents: [string, boolean, string | undefined][] = [["a UTC agent", true, undefined], ["a New York agent", true, "America/New_York"], ["no agent", false, undefined]];

describe("scheduleSpecs agrees with what v1 decided before", () => {
  for (const [gname, skills] of grantSets) {
    for (const [vname, voice] of voices) {
      for (const [aname, known, timezone] of agents) {
        it(`skills: ${aname}, ${gname}, ${vname}`, () => {
          const agent = known ? { guid: "g1", timezone, skills } : undefined;
          const old = oldSkills(agent, voice);
          const now = scheduleSpecs({ name: "bot", agent, voice, dropsConnected: 0 }).skills;
          if (!old) return expect(now).toBeNull();
          expect(now).not.toBeNull();
          expect(now!.id).toBe("skills:g1");
          expect(now!.timezone).toBe(old.spec.timezone);
          expect(now!.recapEverySeconds ? `${now!.recapEverySeconds} seconds` : undefined).toBe(old.spec.intervals?.[0].every);
          expect(now!.times).toEqual(old.spec.calendars ?? []);
          expect(now!.recaps).toEqual(old.recaps);
        });
      }
    }
    for (const connected of [0, 2]) {
      it(`drops: ${gname}, ${connected} connected`, () => {
        const agent = { guid: "g1", skills };
        const old = oldDrops(agent, connected);
        const now = scheduleSpecs({ name: "bot", agent, dropsConnected: connected }).drops;
        if (!old) return expect(now).toBeNull();
        expect(now).toMatchObject({ id: "drops:g1", everyMinutes: old.minutes, version: old.version, channel: old.channel, enabled: old.enabled, connected });
      });
    }
  }

  it("an agent with no guid is named by its name, as v1 did", () => {
    expect(scheduleSpecs({ name: "bot", agent: { skills: [recap()] }, voice: { notifyUser: "U" }, dropsConnected: 0 }).skills!.id).toBe("skills:bot");
    expect(scheduleSpecs({ name: "bot", agent: { skills: [drop()] }, dropsConnected: 1 }).drops!.id).toBe("drops:bot");
  });
});

describe("the whole Temporal schedule the v1 adapters build equals the old one", () => {
  const Q = "tonoman-turns";
  for (const [gname, skills] of grantSets) {
    for (const [vname, voice] of voices) {
      it(`skills: ${gname}, ${vname}`, () => {
        const agent = { guid: "g1", timezone: "Europe/Madrid", skills };
        const old = oldTemporalSkills(agent, voice, "bot", Q);
        const plan = scheduleSpecs({ name: "bot", agent, voice, dropsConnected: 0 }).skills;
        if (!old) return expect(plan).toBeNull();
        const { secs: _secs, ...want } = old;
        expect(skillsTemporalSchedule(plan!, { taskQueue: Q }, "bot")).toEqual(want);
      });
    }
    it(`drops: ${gname}`, () => {
      const agent = { guid: "g1", skills };
      const old = oldTemporalDrops(agent, 2, "bot", Q);
      const plan = scheduleSpecs({ name: "bot", agent, dropsConnected: 2 }).drops;
      if (!old) return expect(plan).toBeNull();
      expect(dropsTemporalSchedule(plan!, { taskQueue: Q }, "bot")).toEqual(old);
    });
  }
});

describe("cronEvery", () => {
  it("turns an interval into a cron of minutes, and of hours", () => {
    expect(cronEvery(300)).toBe("*/5 * * * *");
    expect(cronEvery(60)).toBe("*/1 * * * *");
    expect(cronEvery(30)).toBe("*/1 * * * *"); // never faster than the schedule tick can run
    expect(cronEvery(7200)).toBe("0 */2 * * *");
    expect(cronEvery(5400)).toBe("0 */2 * * *"); // 90 minutes: the next whole hour step
    expect(cronEvery(86400 * 3)).toBe("0 0 * * *");
  });

  it("an interval that does not divide the hour goes up to the next one that does (a cron cannot do uneven gaps)", () => {
    expect(cronEvery(7 * 60)).toBe("*/10 * * * *");
    expect(cronEvery(45 * 60)).toBe("0 */1 * * *");
    expect(cronEvery(25 * 60)).toBe("*/30 * * * *");
    expect(cronEvery(5 * 3600)).toBe("0 */6 * * *");
    expect(cronEvery(13 * 3600)).toBe("0 0 * * *");
  });
});

describe("scheduleRows: the v2 schedule rows of a plan", () => {
  const facts = (skills: Grant[], voice: Voice, connected = 0) => scheduleSpecs({ name: "bot", agent: { guid: "g1", timezone: "America/New_York", skills }, voice, dropsConnected: connected });
  const ctx = { agentId: "bot", poolId: "p1" };

  it("recordings are one row on an interval; each brief time is a row at that time in the agent's zone", () => {
    const rows = scheduleRows(facts([recap(), brief("09:00, 17:30")], { notifyUser: "U1" }), ctx).skills;
    expect(rows).toEqual([
      { id: "skills:g1:every", agentId: "bot", poolId: "p1", skill: "skills-tick", cron: "*/5 * * * *", tz: "America/New_York", input: { agent: "bot" } },
      { id: "skills:g1:at:09:00", agentId: "bot", poolId: "p1", skill: "skills-tick", cron: "0 9 * * *", tz: "America/New_York", input: { agent: "bot" } },
      { id: "skills:g1:at:17:30", agentId: "bot", poolId: "p1", skill: "skills-tick", cron: "30 17 * * *", tz: "America/New_York", input: { agent: "bot" } },
    ]);
  });

  it("a drop watch is one row that runs drops-poll with the Skill version and channel; off means the row is disabled", () => {
    const on = scheduleRows(facts([drop({ config: { every_minutes: 10, output_channel: "C9" } })], undefined, 1), ctx).drops;
    expect(on).toEqual([{ id: "drops:g1", agentId: "bot", poolId: "p1", skill: "drops-poll", cron: "*/10 * * * *", tz: "UTC", enabled: true, input: { agent: "bot", version: dropWatch.version, channel: dropChannel("C9") } }]);
    const off = scheduleRows(facts([drop({ schedule_enabled: false })], undefined, 1), ctx).drops;
    expect(off[0].enabled).toBe(false);
  });

  it("nothing to schedule gives no rows (so the agent's old rows are removed)", () => {
    expect(scheduleRows(facts([], undefined), ctx)).toEqual({ skills: [], drops: [] });
  });
});
