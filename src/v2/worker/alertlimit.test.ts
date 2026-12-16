import { describe, it, expect } from "vitest";
import { alertLimit } from "./alertlimit";

describe("platform failure alerts (#699)", () => {
  it("once per agent and cause an hour: another cause or another agent is told at once", () => {
    let t = 0;
    const a = alertLimit(60 * 60_000, () => t);
    expect(a.due("a1", "permission")).toBe(true);
    t = 59 * 60_000;
    expect(a.due("a1", "permission")).toBe(false);
    expect(a.due("a1", "unreachable")).toBe(true);
    expect(a.due("a2", "permission")).toBe(true);
    t = 60 * 60_000;
    expect(a.due("a1", "permission")).toBe(true);
  });
});
