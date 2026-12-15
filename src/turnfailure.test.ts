import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { failureReason, isNotLoggedInError, notLoggedInNotice, notSignedInSentence, budgetNotice } from "./turnfailure";

describe("turnfailure — safe to import from a Temporal workflow", () => {
  it("imports NOTHING, which is the entire reason this file exists", () => {
    // A workflow is bundled into a sandbox with no Node built-ins. These helpers first lived in
    // `authflow.ts`, which imports `node:child_process` to drive the harness — and the workflow
    // importing it failed the webpack build with `Module not found: node:child_process`. The worker
    // then never started at all, which presents as a HANG rather than as a bad import.
    //
    // Asserted on the source rather than trusted, because the failure is far from the change and
    // the next person to add a helper here will reach for an import without thinking.
    const src = readFileSync(new URL("./turnfailure.ts", import.meta.url), "utf8");
    const imports = src.match(/^\s*import\s/gm) ?? [];
    expect(imports).toEqual([]);
  });
});

describe("isNotLoggedInError — the failure that retrying cannot fix", () => {
  it("recognises what the harness actually says", () => {
    // Observed verbatim from a worker with no credential.
    expect(isNotLoggedInError("Not logged in · Please run /login")).toBe(true);
    expect(isNotLoggedInError("OAuth token expired")).toBe(true);
    expect(isNotLoggedInError("invalid api key")).toBe(true);
  });

  // OBSERVED, not imagined. Everything above was written from a guess at what the harness says, and
  // the line the harness ACTUALLY produced when a subscription's refresh token had been rotated
  // away matched none of it - so the person got "I hit an error and couldn't finish that", the
  // generic message this whole function exists to replace. Copied from the worker log verbatim.
  it("matches what the harness really says when the subscription is gone", () => {
    expect(isNotLoggedInError("Failed to authenticate: OAuth session expired and could not be refreshed")).toBe(true);
  });

  it("does not swallow ordinary failures", () => {
    // Over-matching would hide a real bug behind "sign in again", and somebody would sign in
    // repeatedly while the actual fault went unreported.
    expect(isNotLoggedInError("ECONNREFUSED 127.0.0.1:443")).toBe(false);
    expect(isNotLoggedInError("rate limit exceeded")).toBe(false);
    expect(isNotLoggedInError("")).toBe(false);
  });

  it("names the one thing that fixes it, and does not say 'try again'", () => {
    const n = notLoggedInNotice();
    expect(n).toContain("!connect claude");
    expect(n.toLowerCase()).not.toContain("try again");
  });
});

describe("failureReason - the reason, not Temporal's wrapper", () => {
  // The shape that actually reached a person: ActivityFailure("Activity task failed") wrapping the
  // harness's own message. Read as `e.message` this printed the wrapper AND handed the wrapper to
  // isNotLoggedInError, so the agent said "I hit an error and couldn't finish that - Activity task
  // failed" for a plainly diagnosable expired subscription.
  const wrapped = Object.assign(new Error("Activity task failed"), {
    cause: new Error("Failed to authenticate: OAuth session expired and could not be refreshed"),
  });

  it("skips the wrapper and returns what the activity said", () => {
    expect(failureReason(wrapped)).toBe("Failed to authenticate: OAuth session expired and could not be refreshed");
  });

  it("is what makes the auth classification reachable at all", () => {
    expect(isNotLoggedInError("Activity task failed")).toBe(false); // the bug, stated
    expect(isNotLoggedInError(failureReason(wrapped))).toBe(true); // the fix
  });

  it("keeps a real message that arrives unwrapped", () => {
    expect(failureReason(new Error("second brain push rejected"))).toBe("second brain push rejected");
  });

  it("falls back to the wrapper rather than to nothing, when there is no cause", () => {
    // Worse is acceptable; blanker is not - an empty reason reads as the agent having no idea.
    expect(failureReason(new Error("Activity task failed"))).toBe("Activity task failed");
  });

  it("survives a cause cycle", () => {
    const a: { message: string; cause?: unknown } = { message: "Activity task failed" };
    a.cause = a;
    expect(failureReason(a)).toBe("Activity task failed");
  });
});

describe("budgetNotice: what a person is told when the gateway refuses a turn for its budget", () => {
  const day = "This agent has used its budget for today. It can be used again at 00:00 UTC.";
  const month = "This agent has used its budget for this month. It can be used again on 1 January, 00:00 UTC.";
  const person = "You have used your budget for this month with this agent. It can be used again on 1 January, 00:00 UTC.";
  const body = (m: string) => JSON.stringify({ type: "error", error: { type: "budget_exceeded", message: m } });

  it("the gateway's own sentence, with a warning sign in front: from the error body", () => {
    expect(budgetNotice(body(day))).toBe(`⚠️ ${day}`);
    expect(budgetNotice(body(person))).toBe(`⚠️ ${person}`);
  });
  it("the text Claude Code prints for it (from a real refused job: `API Error: 402 <message>`), with or without the JSON body behind it", () => {
    expect(budgetNotice(`API Error: 402 ${day}`)).toBe(`⚠️ ${day}`);
    expect(budgetNotice(`API Error: 402 ${month}`)).toBe(`⚠️ ${month}`);
    expect(budgetNotice(`API Error: 402 ${person}`)).toBe(`⚠️ ${person}`);
    expect(budgetNotice(`API Error: 402 ${body(day)}`)).toBe(`⚠️ ${day}`);
    expect(budgetNotice(`model_error: API Error: 402 ${day}`)).toBe(`⚠️ ${day}`);
  });
  it("a JSON message with escapes is read as JSON", () => {
    expect(budgetNotice(body('It said "no". Back at 00:00 UTC.'))).toBe('⚠️ It said "no". Back at 00:00 UTC.');
  });
  it("anything else is not a budget refusal: other 402s, other errors, a word in a longer text, empty", () => {
    for (const s of ["", "API Error: 402 payment required", "API Error: 429 rate limited", "budget_exceeded", "the budget_exceeded rule is documented", "API Error: 500 This agent has used its budget for today", `{"type":"error","error":{"type":"overloaded","message":"${day}"}}`]) {
      expect(budgetNotice(s), s).toBeUndefined();
    }
  });
  it("the message is cut at 300 characters and has no control characters", () => {
    const long = budgetNotice(body("x".repeat(1000)))!;
    expect(long.length).toBeLessThanOrEqual(302 + 1);
    expect(budgetNotice(body("one" + String.fromCharCode(7) + "two" + String.fromCharCode(10) + "three"))).toBe("⚠️ one two three");
  });
  it("it is a pure string function: it imports nothing (this file may run in a Temporal workflow)", () => {
    expect(readFileSync(new URL("./turnfailure.ts", import.meta.url), "utf8")).not.toMatch(/^import /m);
  });
});

describe("notSignedInSentence - one plain sentence, no command (second-brain#613, C3)", () => {
  it("says what is wrong and what to do, and never a command or a code block", () => {
    const t = notSignedInSentence();
    expect(t).toContain("my Claude sign-in has expired or is missing");
    expect(t).toContain("Send me a direct message");
    expect(t).not.toMatch(/!connect|`|claude auth login|\/login/i);
    expect(t.split(/[.!?:]\s/).length).toBeLessThanOrEqual(3);
  });
  it("is ready for the Hub's sign-in page: with a link it ends with the link, and says nothing about a direct message", () => {
    const t = notSignedInSentence({ link: "https://hub.example/acme/agents/a1/sign-in" });
    expect(t.endsWith("https://hub.example/acme/agents/a1/sign-in")).toBe(true);
    expect(t).not.toContain("direct message");
    expect(t).not.toMatch(/!connect|`/);
  });
  it("puts nothing but an https address with no spaces in a reply", () => {
    for (const link of ["http://hub.example/x", "javascript:alert(1)", "https://hub.example/a b", "https://hub.example/`x`", "", null, undefined]) {
      expect(notSignedInSentence({ link }), String(link)).toContain("direct message");
    }
  });
  it("names the provider when it is not Claude", () => {
    expect(notSignedInSentence({ provider: "ChatGPT" })).toContain("my ChatGPT sign-in");
  });
  it("the expiry that reached Rod-Second in Teams is a sign-in problem, quoted from the worker log", () => {
    expect(isNotLoggedInError("Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again")).toBe(true);
  });
});
