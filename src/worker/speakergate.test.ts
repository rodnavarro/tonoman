// AGENTACCOUNT-UNKNOWN-NO-TURN (agent-account.md in Tonoman Cloud): the deterministic check made
// before any inference.
import { describe, it, expect } from "vitest";
import { knowsSpeaker, noticeLimiter, principalOf, unknownSpeakerNotice } from "./speakergate";

const PEOPLE = [
  { kind: "slack_user_id", value: "U0AAAAAAA1", label: "Priya Raman" },
  { kind: "email", value: "U0AAAAAAA2", label: "not a Slack id" },
];

describe("who the agent answers", () => {
  it("AGENTACCOUNT-UNKNOWN-NO-TURN a person registered with that Slack id is known; anyone else is not", () => {
    expect(knowsSpeaker(PEOPLE, "U0AAAAAAA1")).toBe(true);
    expect(knowsSpeaker(PEOPLE, "U0AAAAAAA9")).toBe(false);
    // Only a Slack id counts, never another kind of identifier that happens to match.
    expect(knowsSpeaker(PEOPLE, "U0AAAAAAA2")).toBe(false);
    // A registry that knows nobody yet: nobody is known.
    expect(knowsSpeaker([], "U0AAAAAAA1")).toBe(false);
  });

  it("AGENTACCOUNT-UNKNOWN-NO-TURN an agent with no registry answers everyone, as before", () => {
    expect(knowsSpeaker(undefined, "U0AAAAAAA9")).toBe(true);
  });

  it("AGENTACCOUNT-UNKNOWN-NO-TURN the notice is fixed words that say who can add them", () => {
    expect(unknownSpeakerNotice("Atlas")).toBe("I don't know who you are yet, so I can't help here. Ask an owner or admin of your team to give you access to Atlas in Tonoman Cloud.");
    // ACCOUNT-NO-EMAIL-NO-GUESS: the person is shown their own Slack id, which is what an admin allows.
    expect(unknownSpeakerNotice("Atlas", "U0AAAAAAA9")).toBe("I don't know who you are yet, so I can't help here. Ask an owner or admin of your team to give you access to Atlas in Tonoman Cloud — your Slack id is U0AAAAAAA9.");
    expect(unknownSpeakerNotice("Atlas", "00000000-0000-0000-0000-000000000001", "teams")).toBe("I don't know who you are yet, so I can't help here. Ask an owner or admin of your team to give you access to Atlas in Tonoman Cloud — your Microsoft id is 00000000-0000-0000-0000-000000000001.");
  });

  it("AGENTACCOUNT-UNKNOWN-NO-TURN three messages in a row get one notice; it is said again after ten minutes", () => {
    let t = 0;
    const gate = noticeLimiter(10 * 60 * 1000, () => t);
    expect(gate.shouldSay("atlas", "D1", "U9")).toBe(true);
    t += 30_000;
    expect(gate.shouldSay("atlas", "D1", "U9")).toBe(false);
    expect(gate.shouldSay("atlas", "D1", "U9")).toBe(false);
    // Another person, another conversation, another agent: each its own.
    expect(gate.shouldSay("atlas", "D1", "U8")).toBe(true);
    expect(gate.shouldSay("atlas", "C2", "U9")).toBe(true);
    expect(gate.shouldSay("globex", "D1", "U9")).toBe(true);
    t += 10 * 60 * 1000;
    expect(gate.shouldSay("atlas", "D1", "U9")).toBe(true);
  });
});

describe("on Teams (TEAMS-PERSON-IS-ACCOUNT in Tonoman Cloud)", () => {
  it("TEAMS-PERSON-IS-ACCOUNT a person granted access is known by their Entra id on a Teams agent", () => {
    expect(knowsSpeaker([{ kind: "teams_user", value: "aad-ben", label: "Ben" }], "aad-ben")).toBe(true);
    expect(knowsSpeaker([{ kind: "teams_user", value: "aad-ben", label: "Ben" }], "aad-other")).toBe(false);
  });
});

describe("principalOf: the one answer to who is speaking", () => {
  const principals = [
    { kind: "slack_user_id", value: "U0SLACK", label: "Ana" },
    { kind: "teams_user", value: "10431e68-a7ac-46b1-8d9e-da2c23a59ea3", label: "Ben" },
  ];
  it("finds a Slack person by their Slack id and a Teams person by their Entra id", () => {
    expect(principalOf(principals, "U0SLACK")?.label).toBe("Ana");
    expect(principalOf(principals, "10431e68-a7ac-46b1-8d9e-da2c23a59ea3")?.label).toBe("Ben");
  });
  it("anyone the access check lets in is someone the turn can name", () => {
    for (const p of principals) expect(knowsSpeaker(principals, p.value)).toBe(principalOf(principals, p.value) !== undefined);
    expect(principalOf(principals, "U0NOBODY")).toBeUndefined();
  });
});

describe("a speaker who is an account (the Hub chat)", () => {
  const ACCT = "11111111-2222-4333-8444-555555555555";
  const WITH = [...PEOPLE, { kind: "account", value: ACCT, label: "Priya Raman" }];
  it("HUB-SPEAKER-IS-AN-ACCOUNT a granted account is known, with the label the turn uses; an ungranted one is not", () => {
    expect(knowsSpeaker(WITH, ACCT)).toBe(true);
    expect(principalOf(WITH, ACCT)?.label).toBe("Priya Raman");
    expect(knowsSpeaker(PEOPLE, ACCT)).toBe(false);
    expect(knowsSpeaker(WITH, "99999999-2222-4333-8444-555555555555")).toBe(false);
  });
  it("an account principal never matches a Slack or Teams id, and Slack and Teams still match", () => {
    expect(knowsSpeaker([{ kind: "account", value: ACCT, label: "x" }], "U0AAAAAAA1")).toBe(false);
    expect(knowsSpeaker(WITH, "U0AAAAAAA1")).toBe(true);
    expect(knowsSpeaker([{ kind: "teams_user", value: "aad-ben", label: "Ben" }], "aad-ben")).toBe(true);
  });
});
