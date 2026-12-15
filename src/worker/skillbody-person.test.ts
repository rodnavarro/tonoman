// The record of a recording run (agent, skill, instance, item key) must be one for each PERSON on a per-person agent: two people can have the same recording id (found on a stack: they shared one record).
import { describe, it, expect } from "vitest";
import { plaudPollBody, type SkillEnv } from "./skillbody";

const rec = { id: "fake-rec-1", title: "Weekly sync", stamp: "2026-12-01-1049", minutes: 10 };
function env(found: { id: string; title: string; stamp: string; minutes: number; user?: string; notify?: string }[], recordPerPerson = true) {
  const started: { id: string; input: Record<string, unknown> }[] = [];
  const asked: unknown[] = [];
  const e = {
    act: {
      voicePlan: async () => ({ skill: { name: "meeting-recap", version: 1 } }),
      findNewRecordings: async () => found,
      skillRunStatus: async (q: unknown) => (asked.push(q), undefined),
      sayVerbatim: async () => {},
    },
    startRun: async (id: string, input: Record<string, unknown>) => void started.push({ id, input }),
    isAlreadyStarted: () => false,
    recordPerPerson,
  } as unknown as SkillEnv;
  return { e, started, asked };
}

describe("the poll keys the record of a recording by person", () => {
  it("two people, one recording id: two different item keys, each looked up under its own key, and the notify of each person", async () => {
    const { e, started, asked } = env([
      { ...rec, user: "acct-1", notify: "U1" },
      { ...rec, user: "acct-2", notify: "U2" },
    ]);
    await plaudPollBody(e, { agent: "g", notify: "UOWNER" });
    expect(started.map((s) => s.input.itemKey)).toEqual(["fake-rec-1:U1", "fake-rec-1:U2"]);
    expect(asked.map((q) => (q as { itemKey: string }).itemKey)).toEqual(["fake-rec-1:U1", "fake-rec-1:U2"]);
    expect(started.map((s) => s.input.recordingId)).toEqual(["fake-rec-1", "fake-rec-1"]); // the handle to fetch with is the recording's own
  });
  it("a shared account keeps the plain key", async () => {
    const { e, started } = env([{ ...rec }]);
    await plaudPollBody(e, { agent: "g", notify: "UOWNER" });
    expect(started[0].input.itemKey).toBe("fake-rec-1");
  });
  it("v1 (no flag) keeps one record for a recording id, as before", async () => {
    const { e, started } = env([{ ...rec, user: "acct-1", notify: "U1" }], false);
    await plaudPollBody(e, { agent: "g", notify: "UOWNER" });
    expect(started[0].input.itemKey).toBe("fake-rec-1");
  });
});
