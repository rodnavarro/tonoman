import { describe, it, expect } from "vitest";
import { runtimeSkillRun } from "./skillrecord";

function fake(fail = false) {
  const calls: [string, unknown][] = [];
  const go = async (n: string, r: unknown) => {
    calls.push([n, r]);
    if (fail) throw new Error("runtime-api down");
  };
  return {
    calls,
    client: {
      openSkillRecord: (r: unknown) => go("open", r),
      closeSkillRecord: (r: unknown) => go("close", r),
      skillRecordStatus: async (q: unknown) => (await go("status", q), { status: "done" as const, attempts: 2 }),
    },
  };
}

describe("the v2 skill record of a worker", () => {
  it("sends the record to runtime-api; the first copy of a Skill has no instance", async () => {
    const f = fake();
    const s = runtimeSkillRun(f.client as never);
    await s.open("bot", "meeting-recap", "k1", 3, { trigger: "schedule", forUser: "U1", instance: "meeting-recap" });
    await s.open("bot", "meeting-recap", "k1", 3, { instance: "recap-2" });
    await s.close("bot", "meeting-recap", "k1", "done", undefined, { summary: "filed", links: [{ label: "page", url: "u" }] });
    expect(f.calls[0][1]).toMatchObject({ agent: "bot", skill: "meeting-recap", itemKey: "k1", version: 3, instance: undefined, forUser: "U1" });
    expect(f.calls[1][1]).toMatchObject({ instance: "recap-2" });
    expect(f.calls[2][1]).toMatchObject({ status: "done", result: { summary: "filed", links: [{ label: "page", url: "u" }] } });
    expect(await s.status("bot", "meeting-recap", "k1")).toEqual({ status: "done", attempts: 2 });
  });

  it("trims the summary to 2000 characters", async () => {
    const f = fake();
    await runtimeSkillRun(f.client as never).close("bot", "s", "k", "done", undefined, { summary: "x".repeat(5000) });
    expect(((f.calls[0][1] as { result: { summary: string } }).result.summary).length).toBe(2000);
  });

  it("never throws: a record that cannot be written does not stop a recording, and a status that cannot be read says no record", async () => {
    const f = fake(true);
    const logs: string[] = [];
    const s = runtimeSkillRun(f.client as never, (l) => logs.push(l));
    await s.open("bot", "s", "k", 1);
    await s.close("bot", "s", "k", "failed", "why");
    expect(await s.status("bot", "s", "k")).toBeUndefined();
    expect(logs.length).toBe(3);
  });
});
