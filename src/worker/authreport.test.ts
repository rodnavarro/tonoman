// #182 review: Cloud's auth-state route records the AGENT's state and takes no person. A per-person agent's outcome is one person's, and
// written as the agent's it would move the badge every one of its people sees. So a v2 worker tells Cloud only an agent-level outcome.
import { describe, it, expect } from "vitest";
import { reportsAuthStateToCloud } from "./worker";

describe("which login outcomes a v2 worker tells Cloud", () => {
  it("a shared or seat agent's outcome is told; a per-person agent's (one person's login) is not", () => {
    expect(reportsAuthStateToCloud({ inference_mode: "shared" })).toBe(true);
    expect(reportsAuthStateToCloud({})).toBe(true);
    expect(reportsAuthStateToCloud({ inference_mode: "per_user" })).toBe(false);
  });
});
