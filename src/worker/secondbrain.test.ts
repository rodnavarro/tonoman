import { describe, it, expect } from "vitest";
import { redact, contextNote, nowLine } from "./secondbrain";

describe("redact", () => {
  it("removes the token from output, because the one place a credential leaks is an error nobody expected to contain one", () => {
    const out = "fatal: could not read from https://x-access-token:ghp_SECRET123@github.com/acme/brain";
    const red = redact(out, "ghp_SECRET123");
    expect(red).not.toContain("ghp_SECRET123");
  });

  it("also strips any user:pass in a URL, whatever the token happened to be", () => {
    const red = redact("remote: https://someone:hunter2@example.com/x.git denied", "");
    expect(red).not.toContain("hunter2");
    expect(red).toContain("//***:***@");
  });

  it("leaves ordinary output alone", () => {
    expect(redact("fatal: repository not found", "tok")).toBe("fatal: repository not found");
  });
});

describe("contextNote", () => {
  it("is empty when nothing is granted, so no note is prepended to the turn", () => {
    expect(contextNote([])).toBe("");
  });

  it("names each source and its path, and says to say so when the answer is not there", () => {
    const note = contextNote([{ dir: "/root/.tonoman/secondbrain/a/1", label: "Initech second brain" }]);
    expect(note).toContain("Initech second brain: /root/.tonoman/secondbrain/a/1");
    expect(note.toLowerCase()).toContain("say so");
  });
});

describe("contextNote — whose accounts are whose, and what time it is", () => {
  const ready = [{ dir: "/brain/team-wiki", label: "Rod team-wiki" }];

  it("lists the tenant's connections, so the agent answers about THEIRS", () => {
    // Asked about calendars with none of this, the agent answered from its own tool inventory and
    // told Rod to authorize a claude.ai connector — nothing to do with the three Google calendars
    // the tenant actually had.
    const note = contextNote(ready, "America/New_York", [
      { kind: "google", alias: "work", label: null, status: "connected" },
      { kind: "ics", alias: "globex", label: "Globex Outlook ICS", status: "pending" },
    ]);
    expect(note).toContain("google/work");
    expect(note).toContain("ics/globex (Globex Outlook ICS)");
  });

  it("marks a connection that is NOT usable, rather than listing it as if it worked", () => {
    const note = contextNote(ready, "", [{ kind: "ics", alias: "globex", status: "pending" }]);
    expect(note).toMatch(/ics\/globex.*pending, not usable yet/);
  });

  it("says plainly when nothing is connected", () => {
    expect(contextNote(ready, "", [])).toMatch(/no outside accounts connected/);
  });

  it("names the timezone and which field carries local time", () => {
    const note = contextNote(ready, "America/New_York");
    expect(note).toContain("America/New_York");
    expect(note).toContain("local_time");
  });

  it("says nothing about a clock when the tenant is on UTC", () => {
    // Nothing to disambiguate, and an instruction with no purpose is context spent for nothing.
    expect(contextNote(ready, "UTC")).not.toContain("ALWAYS answer in their local time");
  });

  it("with no second brain at all: no accounts and no brain text, only what time it is (#567: the clock is on every turn)", () => {
    const now = new Date("2026-12-16T04:35:00Z");
    expect(contextNote([], "America/New_York", [{ kind: "google", alias: "work" }], "", false, { now })).toBe(nowLine("America/New_York", now));
    expect(contextNote([], "", [{ kind: "google", alias: "work" }])).toBe("");
  });
});

describe("contextNote — the agent's current name is live, not baked in the prose", () => {
  const ready = [{ dir: "/d/1", label: "Initech second brain" }];

  it("states the name and declares it authoritative over the instructions", () => {
    const note = contextNote(ready, "", [], "Roxane");
    expect(note).toContain("Your name is Roxane");
    expect(note).toMatch(/authoritative/);
    expect(note).toMatch(/out of date/);
  });

  it("puts the name FIRST, ahead of the second brain — a name question must not fall through to it", () => {
    const note = contextNote(ready, "", [], "Roxane");
    expect(note.indexOf("Your name is Roxane")).toBeLessThan(note.indexOf("second brain"));
  });

  it("injects the name even with NO second brain — the case the old early-return swallowed", () => {
    // This is the whole point: rename an agent with no brain and it still introduces itself anew.
    const note = contextNote([], "America/New_York", [], "Roxane");
    expect(note).toContain("Your name is Roxane");
  });

  it("says nothing about a name when none is given, so the prose still governs", () => {
    expect(contextNote(ready, "", [])).not.toContain("Your name is");
  });
});

describe("contextNote — accounts that could not be read, and a zone that is the tenant's (v2)", () => {
  const ready = [{ dir: "/brain/team-wiki", label: "Rod team-wiki" }];
  it("an empty list says none are connected; an UNKNOWN list (null) never does", () => {
    expect(contextNote(ready, "", [])).toMatch(/no outside accounts connected/);
    const unknown = contextNote(ready, "", null);
    expect(unknown).not.toMatch(/no outside accounts connected/);
    expect(unknown).toMatch(/could not be read for this turn/);
    expect(unknown).toMatch(/Do not say that none are connected/);
  });
  it("some kinds unreadable: the readable ones are listed, the others are named as unknown, and the list is not called the only accounts", () => {
    const note = contextNote(ready, "", [{ kind: "plaud", alias: "mine", label: "Mine", status: "connected" }], "", false, { unreadable: ["google"] });
    expect(note).toContain("plaud/mine (Mine)");
    expect(note).toMatch(/google.*could not be read/s);
    expect(note).not.toMatch(/These are the only accounts that are theirs/);
    expect(note).not.toMatch(/no outside accounts connected/);
  });
  it("some kinds unreadable and nothing readable is still not 'none connected'", () => {
    const note = contextNote(ready, "", [], "", false, { unreadable: ["plaud", "ics"] });
    expect(note).not.toMatch(/no outside accounts connected/);
    expect(note).toMatch(/plaud, ics.*could not be read/s);
  });
  it("v1 (no options) is unchanged: the person's zone wording and the 'only accounts' sentence", () => {
    const note = contextNote(ready, "America/New_York", [{ kind: "google", alias: "work", status: "connected" }]);
    expect(note).toContain("This person is in America/New_York.");
    expect(note).toContain("These are the only accounts that are theirs.");
  });
  it("with the tenant's zone (v2) the note does not claim the person is there", () => {
    const note = contextNote(ready, "America/New_York", [], "", false, { zoneOf: "tenant" });
    expect(note).toContain("The organization's time zone is America/New_York.");
    expect(note).not.toContain("This person is in");
    expect(note).toContain("local_time");
    expect(note).toMatch(/if the person says they are elsewhere/i);
  });
});
