// How a run of one Skill on one item is started: the workflow id and the run input. `!skill`, the Hub's
// Run it now and a poll start the same run, so they dedupe against each other.
import { describe, expect, it } from "vitest";
import { skillRunStart } from "./skillstart";
import { recordingKey } from "./recordingkey";

describe("skillRunStart", () => {
  it("names the run by agent, person and item, and pins the Skill's version", () => {
    const r = skillRunStart({ agent: "nova", skill: "meeting-recap", item: "rec-1", user: "U1", force: false, trigger: "hub", requestedBy: "acct-1" })!;
    expect(r.workflowId).toBe(`skill:nova:U1:${recordingKey("rec-1")}`);
    expect(r.run).toMatchObject({ agent: "nova", skill: "meeting-recap", itemKey: recordingKey("rec-1"), recordingId: "rec-1", notify: "U1", user: "U1", force: false, trigger: "hub", requestedBy: "acct-1" });
    expect(typeof r.run.version).toBe("number");
  });
  it("an instance is part of the run's name and is passed on", () => {
    const r = skillRunStart({ agent: "nova", skill: "meeting-recap", instance: "acme-recap", item: "x", user: "U1", trigger: "command" })!;
    expect(r.workflowId).toBe(`skill:nova~acme-recap:U1:${recordingKey("x")}`);
    expect(r.run.instance).toBe("acme-recap");
  });
  it("a Skill that is not here starts nothing", () => {
    expect(skillRunStart({ agent: "nova", skill: "no-such-skill", item: "x", trigger: "hub" })).toBeUndefined();
  });
});
