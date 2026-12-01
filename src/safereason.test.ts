import { describe, it, expect } from "vitest";
import { scrubbedText } from "./safereason";
import { PROBES } from "./safereason.probes";

describe("scrubbedText (for the worker's log only, marked sensitive-local)", () => {
  for (const [what, text, secret] of PROBES) {
    it(`removes ${what}`, () => {
      const s = scrubbedText(new Error(text));
      expect(s).not.toContain(secret);
    });
  }
  it("keeps the error name and plain words, and is cut to the length asked", () => {
    const e = new Error("remote rejected the push");
    e.name = "GitError";
    expect(scrubbedText(e)).toBe("GitError: remote rejected the push");
    expect(scrubbedText(new Error("x".repeat(500)), 50).length).toBeLessThanOrEqual(50);
    expect(scrubbedText("plain")).toBe("plain");
  });
});
