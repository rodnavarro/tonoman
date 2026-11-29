import { describe, it, expect } from "vitest";
import { makeItemScope } from "./itemscope";

describe("the runtime of a work item", () => {
  it("is taken once: a roster change in the middle of the item does not swap it", async () => {
    let version = 1;
    const s = makeItemScope(async () => ({ version }));
    const seen: number[] = [];
    await s.scope(async () => {
      seen.push((await s.current()).version);
      version = 2; // the roster changes between adopt, admit and runTurn
      seen.push((await s.current()).version);
      await new Promise((r) => setTimeout(r, 5));
      seen.push((await s.current()).version);
    });
    expect(seen).toEqual([1, 1, 1]);
    // The next item sees the new roster.
    expect((await s.current()).version).toBe(2);
  });

  it("two items at once each keep their own", async () => {
    let version = 1;
    const s = makeItemScope(async () => ({ version }));
    const a = s.scope(async () => {
      await new Promise((r) => setTimeout(r, 20));
      return (await s.current()).version;
    });
    version = 2;
    const b = s.scope(async () => (await s.current()).version);
    expect(await Promise.all([a, b])).toEqual([1, 2]);
  });
});
