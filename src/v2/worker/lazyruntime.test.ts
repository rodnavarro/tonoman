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

  it("forwards a sign-in from the Hub's page to the real runtime (auth_start, auth_code)", async () => {
    const calls: unknown[][] = [];
    const real = {
      signInStart: async (...a: unknown[]) => (calls.push(["start", ...a]), { ok: true as const, url: "https://claude.example/oauth" }),
      signInFinish: async (...a: unknown[]) => (calls.push(["finish", ...a]), { ok: true as const }),
    } as never;
    const lazy = lazyTurnRuntime(async () => real, async () => {});
    expect(await lazy.signInStart!("a1", undefined)).toEqual({ ok: true, url: "https://claude.example/oauth" });
    expect(await lazy.signInFinish!("a1", undefined, "hub", "code-1")).toEqual({ ok: true });
    expect(calls).toEqual([
      ["start", "a1", undefined],
      ["finish", "a1", undefined, "hub", "code-1"],
    ]);
  });

  it("the worker's handler answers a Hub sign-in through it, not with 'cannot sign an agent in'", async () => {
    const { makeHandler } = await import("./main");
    const real = { signInStart: async () => ({ ok: true as const, url: "https://claude.example/oauth" }) } as never;
    const handler = makeHandler({} as never, lazyTurnRuntime(async () => real, async () => {}));
    const out = await handler({ kind: "auth_start", payload: { agent: "a1" } } as never, { signal: new AbortController().signal } as never);
    expect(out).toEqual({ state: "done", result: { ok: true, url: "https://claude.example/oauth" } });
  });

  it("is what main.ts gives the handler as `turns`", () => {
    const main = readFileSync(join(__dirname, "main.ts"), "utf8");
    expect(main).toMatch(/const turns = lazyTurnRuntime\(lazy,/);
  });
});
