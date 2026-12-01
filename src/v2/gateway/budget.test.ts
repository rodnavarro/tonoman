// A budget is a soft limit for an agent, and for each person of an agent, for a day and for a month (UTC), in dollars or in tokens.
// It comes from the config of the runtime only. A call that is over it is refused before it goes upstream.
import { describe, it, expect } from "vitest";
import { makeBudgetGuard, mergeBudget, parseBudget, parseAgentBudgets, withAgentBudgets, periodStart, refusalBody, resetAt, type Budget, type Spent } from "./budget";

describe("parseBudget", () => {
  it("reads limits in dollars (the default) or tokens, for an agent and for a person", () => {
    expect(parseBudget({ perAgent: { day: 5, month: 100 }, perUser: { day: 1 } }, "x")).toEqual({ unit: "usd", perAgent: { day: 5, month: 100 }, perUser: { day: 1 } });
    expect(parseBudget({ unit: "tokens", perAgent: { month: 2_000_000 } }, "x").unit).toBe("tokens");
  });
  it("refuses what is not a limit: a text, a negative, NaN, a unit that does not exist, a field it does not know", () => {
    for (const bad of [{ perAgent: { day: "5" } }, { perAgent: { day: -1 } }, { perAgent: { day: NaN } }, { unit: "euros" }, { perAgent: { week: 1 } }, { perPerson: { day: 1 } }, "x", 5, []]) {
      expect(() => parseBudget(bad, "agents[0].budget"), JSON.stringify(bad)).toThrow(/agents\[0\]\.budget/);
    }
  });
  it("a limit of 0 is a limit (the agent may not spend)", () => {
    expect(parseBudget({ perAgent: { day: 0 } }, "x").perAgent).toEqual({ day: 0 });
  });
});

describe("mergeBudget", () => {
  it("the agent's own fields win over the default, field by field; no budget at all is undefined", () => {
    const def: Budget = { unit: "usd", perAgent: { day: 10, month: 200 }, perUser: { day: 2 } };
    expect(mergeBudget(def, { unit: "usd", perAgent: { day: 3 } })).toEqual({ unit: "usd", perAgent: { day: 3, month: 200 }, perUser: { day: 2 } });
    expect(mergeBudget(def, undefined)).toEqual(def);
    expect(mergeBudget(undefined, { unit: "usd", perUser: { month: 9 } })).toEqual({ unit: "usd", perUser: { month: 9 } });
    expect(mergeBudget(undefined, undefined)).toBeUndefined();
  });
});

describe("periods are UTC", () => {
  const now = new Date("2026-11-29T15:30:00Z");
  it("a day starts at 00:00 UTC and a month on the 1st", () => {
    expect(periodStart(now, "day").toISOString()).toBe("2026-11-29T00:00:00.000Z");
    expect(periodStart(now, "month").toISOString()).toBe("2026-11-01T00:00:00.000Z");
  });
  it("it resets at the start of the next one, also across a year", () => {
    expect(resetAt(now, "day").toISOString()).toBe("2026-11-30T00:00:00.000Z");
    expect(resetAt(now, "month").toISOString()).toBe("2026-12-01T00:00:00.000Z");
    expect(resetAt(new Date("2026-12-31T23:59:59Z"), "month").toISOString()).toBe("2027-01-01T00:00:00.000Z");
  });
});

describe("the guard", () => {
  const now = new Date("2026-11-29T15:30:00Z");
  /** What was spent, by [agent, user or '', period]. */
  const spend = (table: Record<string, Spent>) => async (q: { agent: string; user?: string; since: Date }): Promise<Spent> => table[`${q.agent}|${q.user ?? ""}|${q.since.getUTCDate() === 1 ? "month" : "day"}`] ?? { usd: 0, tokens: 0 };
  const guard = (budget: Budget | undefined, table: Record<string, Spent>, extra: { defaultBudget?: Budget } = {}) =>
    makeBudgetGuard({ budgetOf: async () => budget, spent: spend(table), now: () => now, cacheMs: 0, ...extra });

  it("lets a call through when there is no budget, or no agent to count it for", async () => {
    expect(await guard(undefined, {})({ agent: "nova", user: "ann" })).toBeNull();
    expect(await guard({ unit: "usd", perAgent: { day: 1 } }, { "nova||day": { usd: 99, tokens: 0 } })({})).toBeNull();
  });
  it("refuses when the agent has spent its day, and says which, with the reset time", async () => {
    const r = await guard({ unit: "usd", perAgent: { day: 5, month: 100 } }, { "nova||day": { usd: 5, tokens: 0 } })({ agent: "nova", user: "ann" });
    expect(r).toMatchObject({ scope: "agent", period: "day", unit: "usd", limit: 5 });
    expect(r!.resetAt.toISOString()).toBe("2026-11-30T00:00:00.000Z");
  });
  it("is under the limit until it is reached: 4.99 of 5 is allowed", async () => {
    expect(await guard({ unit: "usd", perAgent: { day: 5 } }, { "nova||day": { usd: 4.99, tokens: 0 } })({ agent: "nova" })).toBeNull();
  });
  it("the month limit counts the month, and a person is counted for that person only", async () => {
    const b: Budget = { unit: "usd", perAgent: { month: 100 }, perUser: { day: 1 } };
    expect(await guard(b, { "nova||month": { usd: 100, tokens: 0 } })({ agent: "nova", user: "ann" })).toMatchObject({ scope: "agent", period: "month" });
    expect(await guard(b, { "nova|ann|day": { usd: 1, tokens: 0 } })({ agent: "nova", user: "ann" })).toMatchObject({ scope: "user", period: "day" });
    expect(await guard(b, { "nova|ann|day": { usd: 1, tokens: 0 } })({ agent: "nova", user: "bob" })).toBeNull(); // another person is not stopped
    expect(await guard(b, { "nova|ann|day": { usd: 1, tokens: 0 } })({ agent: "nova" })).toBeNull(); // no person (a job): only the agent's limits
  });
  it("a refusal says how many of the counted calls were of a model with no price (money counted at the ceiling), and says nothing when there were none", async () => {
    const b: Budget = { unit: "usd", perAgent: { day: 5 } };
    expect(await guard(b, { "nova||day": { usd: 5, tokens: 0, unpriced: 3 } })({ agent: "nova" })).toMatchObject({ scope: "agent", unpriced: 3 });
    const none = await guard(b, { "nova||day": { usd: 5, tokens: 0, unpriced: 0 } })({ agent: "nova" });
    expect(none).not.toBeNull();
    expect(none).not.toHaveProperty("unpriced");
    expect(JSON.stringify(refusalBody(none!))).not.toMatch(/unpriced/); // the person's answer is the same sentence as ever
  });
  it("counts tokens (input and output) when the unit is tokens", async () => {
    const b: Budget = { unit: "tokens", perAgent: { day: 1000 } };
    expect(await guard(b, { "nova||day": { usd: 0, tokens: 1000 } })({ agent: "nova" })).toMatchObject({ unit: "tokens", limit: 1000 });
    expect(await guard(b, { "nova||day": { usd: 999, tokens: 999 } })({ agent: "nova" })).toBeNull();
  });
  it("a limit of 0 refuses at once", async () => {
    expect(await guard({ unit: "usd", perAgent: { day: 0 } }, {})({ agent: "nova" })).toMatchObject({ scope: "agent", limit: 0 });
  });
  it("uses the default budget for an agent that has none of its own", async () => {
    const g = makeBudgetGuard({ budgetOf: async () => undefined, defaultBudget: { unit: "usd", perAgent: { day: 2 } }, spent: spend({ "nova||day": { usd: 2, tokens: 0 } }), now: () => now, cacheMs: 0 });
    expect(await g({ agent: "nova" })).toMatchObject({ limit: 2 });
  });
  it("asks the database again only after the cache time, so a busy agent does not cost a query for each call", async () => {
    let asked = 0;
    let t = now.getTime();
    const g = makeBudgetGuard({ budgetOf: async () => ({ unit: "usd", perAgent: { day: 5 } }), spent: async () => (asked++, { usd: 0, tokens: 0 }), now: () => new Date(t), cacheMs: 5000 });
    await g({ agent: "nova" });
    await g({ agent: "nova" });
    expect(asked).toBe(1);
    t += 6000;
    await g({ agent: "nova" });
    expect(asked).toBe(2);
  });
  it("a failure of the lookup lets the call through (a budget is soft; it never stops a turn because the database was slow)", async () => {
    const g = makeBudgetGuard({ budgetOf: async () => ({ unit: "usd", perAgent: { day: 1 } }), spent: async () => { throw new Error("db down"); }, now: () => now, cacheMs: 0 });
    expect(await g({ agent: "nova" })).toBeNull();
  });
});

describe("refusalBody", () => {
  it("has the shape of an Anthropic error, and a message a person can read", () => {
    const b = refusalBody({ scope: "agent", period: "day", unit: "usd", limit: 5, spent: 5.2, resetAt: new Date("2026-11-30T00:00:00Z") });
    expect(b).toMatchObject({ type: "error", error: { type: "budget_exceeded" } });
    expect(b.error.message).toBe("This agent has used its budget for today. It can be used again at 00:00 UTC.");
    expect(refusalBody({ scope: "user", period: "month", unit: "tokens", limit: 1, spent: 2, resetAt: new Date("2026-12-01T00:00:00Z") }).error.message).toBe("You have used your budget for this month with this agent. It can be used again on 1 December, 00:00 UTC.");
  });
  it("does not show the limit or what was spent (they are not for the person)", () => {
    expect(JSON.stringify(refusalBody({ scope: "agent", period: "day", unit: "usd", limit: 12.34, spent: 56.78, resetAt: new Date("2026-11-30T00:00:00Z") }))).not.toMatch(/12\.34|56\.78/);
  });
});

describe("TONOMAN_AGENT_BUDGETS: the budget of named agents, set in the runtime's environment (a Cloud agent's config cannot carry one)", () => {
  it("reads {\"<agent id>\": a budget}; a bad one stops the start with a message that names the agent", () => {
    expect(parseAgentBudgets('{"test-a":{"unit":"tokens","perAgent":{"day":50}}}', "X")).toEqual({ "test-a": { unit: "tokens", perAgent: { day: 50 } } });
    expect(parseAgentBudgets(undefined, "X")).toEqual({});
    for (const bad of ["[]", '"x"', "{", '{"a":{"unit":"euros"}}', '{"":{"unit":"usd"}}', '{"a":[]}']) expect(() => parseAgentBudgets(bad, "X"), bad).toThrow(/X/);
    expect(() => parseAgentBudgets('{"test-a":{"unit":"euros"}}', "X")).toThrow(/test-a/);
  });
  it("a named agent has that budget (it wins over the one in its config); any other agent has what it had, and no default is added", async () => {
    const base = async (a: string) => (a === "cfg" ? ({ unit: "usd", perAgent: { day: 9 } } as Budget) : undefined);
    const budgetOf = withAgentBudgets(base, { "test-a": { unit: "tokens", perAgent: { day: 50 } }, cfg: { unit: "tokens", perAgent: { day: 1 } } });
    expect(await budgetOf("test-a")).toEqual({ unit: "tokens", perAgent: { day: 50 } });
    expect(await budgetOf("cfg")).toEqual({ unit: "tokens", perAgent: { day: 1 } });
    expect(await budgetOf("andrion-agent")).toBeUndefined();
  });
  it("ids that are names of Object.prototype are not named agents: they get no budget", async () => {
    const budgetOf = withAgentBudgets(async () => undefined, { "test-a": { unit: "tokens", perAgent: { day: 50 } } });
    for (const id of ["constructor", "toString", "__proto__", "hasOwnProperty", "valueOf"]) expect(await budgetOf(id), id).toBeUndefined();
  });
  it("through the guard: only the named agent is stopped", async () => {
    const budgetOf = withAgentBudgets(async () => undefined, { "test-a": { unit: "tokens", perAgent: { day: 50 } } });
    const spent: Spent = { usd: 0, tokens: 1000 };
    const guard = makeBudgetGuard({ budgetOf, spent: async () => spent });
    expect(await guard({ agent: "test-a" })).not.toBeNull();
    expect(await guard({ agent: "andrion-agent" })).toBeNull();
    expect(await guard({})).toBeNull();
  });
});
