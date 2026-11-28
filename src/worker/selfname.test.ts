import { describe, expect, it } from "vitest";
import { selfIntro } from "./selfname.js";

describe("AGENT-KNOWS-ITS-NAME", () => {
  it("names the agent by the name its team gave it, not the model's", () => {
    const s = selfIntro("Ovi");
    expect(s).toMatch(/^Your name is Ovi\./);
    expect(s).toContain("you are Ovi");
    expect(s).toContain("Codex");
  });
  it("says nothing when the agent has no name", () => {
    expect(selfIntro(undefined)).toBe("");
    expect(selfIntro("  ")).toBe("");
  });
});
