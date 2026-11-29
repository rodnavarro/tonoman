// Golden tests of the skill workflows: the exact order of the activity calls, `patched()` ids, sleeps
// and child starts of each body. Written BEFORE the bodies moved out of workflows.ts (skillbody.ts), and
// they must pass, unchanged, before and after that move. The snapshots are the record.
//
// The Temporal workflow module is replaced by a recorder, so the real workflow functions run as plain code.
import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  log: [] as unknown[][],
  act: {} as Record<string, (...a: any[]) => any>,
  startChild: undefined as undefined | ((opts: { workflowId: string }) => unknown),
  patched: true,
  startTime: new Date("2026-11-29T10:07:30Z"),
}));

vi.mock("@temporalio/workflow", () => ({
  proxyActivities: () =>
    new Proxy({}, {
      get: (_t, name: string) => async (...args: unknown[]) => {
        h.log.push(["act", name, ...args]);
        return h.act[name]?.(...args);
      },
    }),
  sleep: async (d: unknown) => void h.log.push(["sleep", d]),
  patched: (id: string) => (h.log.push(["patched", id]), h.patched),
  startChild: async (_fn: unknown, opts: { workflowId: string; args: unknown[] }) => {
    h.log.push(["startChild", opts.workflowId, ...opts.args]);
    const e = h.startChild?.(opts);
    if (e) throw e;
  },
  workflowInfo: () => ({ startTime: h.startTime }),
  ParentClosePolicy: { ABANDON: "ABANDON" },
  defineSignal: () => ({}),
  setHandler: () => {},
  condition: async () => true,
  continueAsNew: async () => {},
  isCancellation: () => false,
  CancellationScope: { cancellable: async (f: () => unknown) => f(), current: () => ({ cancel() {} }) },
}));

import { WorkflowExecutionAlreadyStartedError } from "@temporalio/common";
import { runSkillWorkflow, plaudPollWorkflow, dropsPollWorkflow, skillsTickWorkflow, agendaTickWorkflow } from "./workflows";

/** The log with a run of identical entries written once, with a count. */
function compact(log: unknown[][]): unknown[] {
  const out: unknown[] = [];
  let last = "";
  let n = 0;
  for (const e of log) {
    const s = JSON.stringify(e);
    if (s === last) {
      n++;
      out[out.length - 1] = { x: n, entry: e };
    } else {
      n = 1;
      last = s;
      out.push(e);
    }
  }
  return out;
}
const alreadyStarted = () => new WorkflowExecutionAlreadyStartedError("started", "wf", "type");
const ok = async (f: () => Promise<unknown>) => (await f(), compact(h.log));
const failed = async (f: () => Promise<unknown>) => {
  const err = await f().then(() => undefined, (e: Error) => e);
  return { error: err ? `${err.name}: ${err.message}` : null, log: compact(h.log) };
};

beforeEach(() => {
  h.log = [];
  h.act = {};
  h.startChild = undefined;
  h.patched = true;
  vi.spyOn(console, "log").mockImplementation(() => {});
});

const run = (o: Record<string, unknown> = {}) => ({ agent: "bot", skill: "drop-watch", itemKey: "k1", version: 2, ...o });

describe("runSkillWorkflow", () => {
  it("skips an item that is already done", async () => {
    h.act.skillRunStatus = () => ({ status: "done", attempts: 1 });
    expect(await ok(() => runSkillWorkflow(run()))).toMatchSnapshot();
  });

  it("leaves an item that has used its launches", async () => {
    h.act.skillRunStatus = () => ({ status: "failed", attempts: 99 });
    expect(await ok(() => runSkillWorkflow(run()))).toMatchSnapshot();
  });

  it("the first launch announces the recording, runs the Skill and closes the run with its result", async () => {
    h.act.runSkill = () => ({ summary: "it went well", links: [{ label: "page", url: "u" }] });
    expect(await ok(() => runSkillWorkflow(run({ skill: "other", notify: "U1", title: "Standup", minutes: 12, user: "U1", instance: "b", channel: "C9" })))).toMatchSnapshot();
  });

  it("a failed run is recorded, tells the person when it is the last launch or forced, and fails", async () => {
    h.act.runSkill = () => {
      throw new Error("boom");
    };
    expect(await failed(() => runSkillWorkflow(run({ notify: "U1", force: true })))).toMatchSnapshot();
  });

  it("a failed run that is not the last launch says nothing to the person", async () => {
    h.act.skillRunStatus = () => ({ status: "failed", attempts: 1 });
    h.act.runSkill = () => {
      throw new Error("boom");
    };
    expect(await failed(() => runSkillWorkflow(run({ notify: "U1" })))).toMatchSnapshot();
  });

  it("a meeting recap is a prompt: it asks the agent, then waits for the record to say done", async () => {
    let n = 0;
    h.act.skillRunStatus = () => (++n >= 4 ? { status: "done", attempts: 1 } : undefined);
    expect(await ok(() => runSkillWorkflow(run({ skill: "meeting-recap", notify: "U1", recordingId: "rec1", title: "T", minutes: 3 })))).toMatchSnapshot();
  });

  it("a meeting recap that is not filed is asked again, then fails", async () => {
    h.act.skillRunStatus = () => undefined;
    expect(await failed(() => runSkillWorkflow(run({ skill: "meeting-recap", notify: "U1", recordingId: "rec1", force: true })))).toMatchSnapshot();
  });

  it("a meeting recap filed after the nudge ends well", async () => {
    let n = 0;
    h.act.skillRunStatus = () => (++n > 32 ? { status: "done", attempts: 1 } : undefined);
    expect(await ok(() => runSkillWorkflow(run({ skill: "meeting-recap", notify: "U1", recordingId: "rec1" })))).toMatchSnapshot();
  });
});

describe("plaudPollWorkflow", () => {
  const plan = { skill: { name: "meeting-recap", version: 3 } };
  const recs = [
    { id: "r1", title: "One", stamp: "2026-11-29-0900", minutes: 5, user: "U2" },
    { id: "r2", title: "Two", stamp: "2026-11-29-1000", minutes: 6, notify: "U9" },
    { id: "r3", title: "Three", stamp: "2026-11-29-1100", minutes: 7 },
  ];

  it("starts a run for each new recording, skips done and given-up ones, and leaves one already running", async () => {
    h.act.voicePlan = () => plan;
    h.act.findNewRecordings = () => recs;
    h.act.skillRunStatus = (q: { itemKey: string }) => (q.itemKey.includes("r2") ? { status: "done", attempts: 1 } : undefined);
    h.startChild = (o) => (o.workflowId.endsWith("r3") || o.workflowId.includes("r3") ? alreadyStarted() : undefined);
    expect(await ok(() => plaudPollWorkflow({ agent: "bot", notify: "U1" }))).toMatchSnapshot();
  });

  it("a copy has its own logins and runs; maxPerRun takes some; only picks one", async () => {
    h.act.voicePlan = () => plan;
    h.act.findNewRecordings = () => recs;
    expect(await ok(() => plaudPollWorkflow({ agent: "bot", notify: "U1", copy: "meeting-recap-2", maxPerRun: 1 }))).toMatchSnapshot();
    h.log = [];
    expect(await ok(() => plaudPollWorkflow({ agent: "bot", notify: "U1", only: "2026-11-29-1000" }))).toMatchSnapshot();
  });

  it("a Plaud account that cannot be reached says so once a day, and the poll fails", async () => {
    h.act.voicePlan = () => plan;
    h.act.findNewRecordings = () => {
      throw new Error("401");
    };
    expect(await failed(() => plaudPollWorkflow({ agent: "bot", notify: "U1" }))).toMatchSnapshot();
  });
});

describe("dropsPollWorkflow", () => {
  it("tells each person privately, starts one run per new drop, and marks the drops told", async () => {
    h.act.dropLooks = () => [
      { user: "U1", person: "P1", notice: "n1", alive: "a1", instance: "x", news: [{ id: "d 1" }, { id: "d2" }] },
      { user: "U2", news: [] },
    ];
    h.startChild = (o) => (o.workflowId.includes("d2") ? alreadyStarted() : undefined);
    expect(await ok(() => dropsPollWorkflow({ agent: "bot", version: 4, channel: "C1" }))).toMatchSnapshot();
  });

  it("another error from starting a run is not hidden", async () => {
    h.act.dropLooks = () => [{ user: "U1", news: [{ id: "d1" }] }];
    h.startChild = () => new Error("down");
    expect(await failed(() => dropsPollWorkflow({ agent: "bot", version: 4 }))).toMatchSnapshot();
  });
});

describe("skillsTickWorkflow", () => {
  it("polls every due recap copy (one dead login does not stop the others), and starts each due brief", async () => {
    h.act.skillsDue = () => ({ notify: "U1", recaps: ["meeting-recap", "meeting-recap-2"], agendas: ["agenda-brief", "agenda-2"], agendaVersion: 2 });
    h.act.voicePlan = () => ({ skill: { name: "meeting-recap", version: 3 } });
    let calls = 0;
    h.act.findNewRecordings = () => {
      if (++calls === 1) throw new Error("login expired");
      return [];
    };
    h.startChild = (o) => (o.workflowId.endsWith("agenda-2") || o.workflowId.includes("agenda-2:") ? alreadyStarted() : undefined);
    expect(await ok(() => skillsTickWorkflow({ agent: "bot" }))).toMatchSnapshot();
  });

  it("an error other than already started, from a brief, is not hidden", async () => {
    h.act.skillsDue = () => ({ notify: "U1", recaps: [], agendas: ["agenda-brief"], agendaVersion: 2 });
    h.startChild = () => new Error("down");
    expect(await failed(() => skillsTickWorkflow({ agent: "bot" }))).toMatchSnapshot();
  });
});

describe("agendaTickWorkflow", () => {
  it("starts the brief for this minute's slot", async () => {
    expect(await ok(() => agendaTickWorkflow({ agent: "bot", notify: "U1", version: 5 }))).toMatchSnapshot();
  });

  it("the same slot started twice is not an error, and any other error is", async () => {
    h.startChild = () => alreadyStarted();
    expect(await ok(() => agendaTickWorkflow({ agent: "bot", notify: "U1", version: 5 }))).toMatchSnapshot();
    h.log = [];
    h.startChild = () => new Error("down");
    expect(await failed(() => agendaTickWorkflow({ agent: "bot", notify: "U1", version: 5 }))).toMatchSnapshot();
  });
});
