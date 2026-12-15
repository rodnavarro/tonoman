import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { lazyTurnRuntime } from "./lazyruntime";
import { createTurnRuntime } from "./runtime";
import type { TurnRuntime } from "./turns";
import type { SkillRuntime } from "./skills";

describe("the lazy turn runtime", () => {
  it("forwards every method of the real runtime, scope and adopt included", async () => {
    const calls: string[] = [];
    const real: TurnRuntime & SkillRuntime = {
      scope: async (channel, fn) => (calls.push(`scope ${channel}`), fn()),
      adopt: async (a, c) => void calls.push(`adopt ${a} ${c}`),
      admit: async (a) => (calls.push(`admit ${a}`), { admitted: true }),
      runTurn: async () => void calls.push("runTurn"),
      postNotice: async () => void calls.push("postNotice"),
      skillActs: async () => (calls.push("skillActs"), {} as never),
      refresh: async () => void calls.push("refresh"),
      startSkillRun: async () => void calls.push("startSkillRun"),
    };
    const lazy = lazyTurnRuntime(async () => real, async () => void calls.push("startSkillRun"));
    expect(await lazy.scope!("hub", async () => "body")).toBe("body");
    await lazy.adopt!("bot", "C1", {});
    await lazy.admit("bot", {} as never);
    await lazy.runTurn({} as never, {} as never);
    await lazy.postNotice({} as never);
    await lazy.skillActs();
    await lazy.refresh!();
    expect(calls).toEqual(["scope hub", "adopt bot C1", "admit bot", "runTurn", "postNotice", "skillActs", "refresh"]);
  });

  it("forwards the way to ask Cloud's policy gate to admit (#401)", async () => {
    const seen: unknown[] = [];
    const real = { admit: async (_a: string, _e: unknown, cloud: unknown) => (seen.push(cloud), { admitted: true }) } as never;
    const lazy = lazyTurnRuntime(async () => real, async () => {});
    await lazy.admit("bot", {} as never, { apiUrl: "http://cloud.test", token: "tt1.x.y" });
    expect(seen).toEqual([{ apiUrl: "http://cloud.test", token: "tt1.x.y" }]);
  });

  it("has the same keys as the real runtime (a method added there must be forwarded here)", async () => {
    const real = await createTurnRuntime({} as never, new AbortController().signal);
    const lazy = lazyTurnRuntime(async () => real, async () => {});
    expect(Object.keys(lazy).sort()).toEqual(Object.keys(real).sort());
  });

  it("is what main.ts gives the handler as `turns`", () => {
    const main = readFileSync(join(__dirname, "main.ts"), "utf8");
    expect(main).toMatch(/const turns = lazyTurnRuntime\(lazy,/);
  });
});
