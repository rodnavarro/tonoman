// One table of prices: model id (or the part of it that names the model) -> US dollars for a million tokens.
import { describe, it, expect } from "vitest";
import { ceilingPrice, costOf, DEFAULT_PRICES, DEFAULT_PRICES_WRITTEN, parsePrices, priceFor, type PriceTable } from "./prices";

const usage = (inputTokens: number, outputTokens: number, cacheReadTokens = 0, cacheWriteTokens = 0) => ({ inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens });

describe("the default table: its shape is pinned, and it is the table of Anthropic's price page", () => {
  // Checked on 2026-12-01 against https://platform.claude.com/docs/en/about-claude/pricing (USD for a million tokens; 5-minute cache writes).
  const MODELS = [
    "claude-fable-5", "claude-fable-5-1", "claude-fable-5-2", "claude-haiku-4-5", "claude-haiku-5-5", "claude-opus-4-5", "claude-opus-4-6", "claude-opus-4-7", "claude-opus-4-8",
    "claude-opus-5", "claude-opus-5-5", "claude-sonnet-4-5", "claude-sonnet-4-6", "claude-sonnet-5", "claude-sonnet-5-5",
  ];
  it("holds exactly these models (a change is deliberate: it changes this list and the check date)", () => {
    expect(Object.keys(DEFAULT_PRICES).sort()).toEqual([...MODELS].sort());
    expect(DEFAULT_PRICES_WRITTEN).toBe("2026-12-01");
  });
  it("every model has four positive prices, and the shape of the page: output 5 times input, a 5-minute cache write 1.25 times input, a cache read 0.1, 0.05 or 0.025 times input", () => {
    for (const [name, p] of Object.entries(DEFAULT_PRICES)) {
      for (const k of ["input", "output", "cacheRead", "cacheWrite"] as const) expect(p[k], `${name}.${k}`).toBeGreaterThan(0);
      expect(p.output / p.input, name).toBeCloseTo(5, 6);
      expect(p.cacheWrite / p.input, name).toBeCloseTo(1.25, 6);
      expect([0.1, 0.05, 0.025].some((m) => Math.abs(p.cacheRead / p.input - m) < 1e-9), `${name} cache read ${p.cacheRead / p.input}x`).toBe(true);
    }
  });
  it("the values of the page, model by model", () => {
    const v = (name: string) => { const p = DEFAULT_PRICES[name]!; return [p.input, p.output, p.cacheRead, p.cacheWrite]; };
    expect(v("claude-haiku-4-5")).toEqual([1, 5, 0.1, 1.25]);
    expect(v("claude-sonnet-4-6")).toEqual([3, 15, 0.3, 3.75]);
    expect(v("claude-sonnet-4-5")).toEqual([3, 15, 0.3, 3.75]);
    expect(v("claude-sonnet-5")).toEqual([2, 10, 0.2, 2.5]);
    expect(v("claude-sonnet-5-5")).toEqual([2, 10, 0.1, 2.5]);
    expect(v("claude-opus-5-5")).toEqual([4, 20, 0.2, 5]);
    for (const m of ["claude-opus-5", "claude-opus-4-8", "claude-opus-4-7", "claude-opus-4-6", "claude-opus-4-5"]) expect(v(m), m).toEqual([5, 25, 0.5, 6.25]);
    expect(v("claude-fable-5-2")).toEqual([8, 40, 0.2, 10]);
    expect(v("claude-fable-5-1")).toEqual([10, 50, 0.25, 12.5]);
    expect(v("claude-fable-5")).toEqual([10, 50, 1, 12.5]);
    expect(v("claude-haiku-5-5")).toEqual([0.1, 0.5, 0.01, 0.125]);
  });
  it("Haiku 5.5 has a higher price for a prompt over 100,000 tokens (all its input, cache reads and writes included)", () => {
    expect(DEFAULT_PRICES["claude-haiku-5-5"]!.longPrompt).toEqual({ above: 100_000, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 });
    for (const [name, p] of Object.entries(DEFAULT_PRICES)) if (name !== "claude-haiku-5-5") expect(p.longPrompt, name).toBeUndefined();
  });
  it("a model id with a longer name does not take the price of a shorter one (opus 5 and opus 5.5, sonnet 5 and sonnet 5.5)", () => {
    expect(priceFor(DEFAULT_PRICES, "claude-opus-5-5-20261101")?.input).toBe(4);
    expect(priceFor(DEFAULT_PRICES, "claude-opus-5-20260901")?.input).toBe(5);
    expect(priceFor(DEFAULT_PRICES, "claude-sonnet-5-5")?.cacheRead).toBe(0.1);
    expect(priceFor(DEFAULT_PRICES, "claude-sonnet-5")?.cacheRead).toBe(0.2);
  });
});

describe("the regional premium of Bedrock", () => {
  // The Anthropic price page: "Regional and multi-region endpoints include a 10 percent premium over global endpoints" (Bedrock, from Sonnet 4.5, Haiku 4.5 and Opus 4.5).
  it("a regional or cross-region profile id (us., eu., apac., au., jp., ca.) costs 10 percent more; global. and a plain id do not", () => {
    const base = DEFAULT_PRICES["claude-sonnet-4-6"]!;
    for (const prefix of ["us.", "eu.", "apac.", "au.", "jp.", "ca."]) {
      const p = priceFor(DEFAULT_PRICES, `${prefix}anthropic.claude-sonnet-4-6-v1:0`)!;
      expect([p.input, p.output, p.cacheRead, p.cacheWrite], prefix).toEqual([3.3, 16.5, 0.33, 4.125]);
    }
    expect(priceFor(DEFAULT_PRICES, "global.anthropic.claude-sonnet-4-6-v1:0")).toEqual(base);
    expect(priceFor(DEFAULT_PRICES, "anthropic.claude-sonnet-4-6-v1:0")).toEqual(base);
    expect(priceFor(DEFAULT_PRICES, "claude-sonnet-4-6")).toEqual(base);
  });
  it("the premium also applies to a long-prompt price, and the table itself is not changed", () => {
    const before = JSON.stringify(DEFAULT_PRICES);
    const p = priceFor(DEFAULT_PRICES, "us.anthropic.claude-haiku-5-5-v1:0")!;
    expect(p.input).toBeCloseTo(0.11, 9);
    expect(p.longPrompt).toMatchObject({ above: 100_000, input: 0.55, output: 2.75 });
    expect(JSON.stringify(DEFAULT_PRICES)).toBe(before);
  });
});

describe("the match of a model id is on a boundary (a name is not a prefix of another model)", () => {
  const input = (id: string) => priceFor(DEFAULT_PRICES, id)?.input;
  it("after the name only the end, a date (-8 digits), a version (-v1, -v1:0), a : or an @ may follow", () => {
    for (const id of ["claude-opus-5-5", "claude-opus-5-5-20261101", "anthropic.claude-opus-5-5-20261101-v1:0", "claude-opus-5-5-v1:0", "claude-opus-5-5:0", "claude-opus-5-5@20261101", "us.anthropic.claude-opus-5-5-v1:0"]) expect(input(id), id).toBeDefined();
    expect(input("claude-opus-5-5-20261101")).toBe(4);
    expect(input("claude-opus-5-20260901")).toBe(5);
  });
  it("another model, a variant or a speed is NOT priced as the model it starts with: claude-opus-5-6, claude-opus-5-5-fast, claude-haiku-5, claude-3-5-sonnet, claude-sonnet-4-6-1m", () => {
    for (const id of ["claude-opus-5-6", "claude-opus-5-5-fast", "claude-opus-5-5-fast-20261101", "claude-haiku-5", "claude-3-5-sonnet-20241022", "claude-sonnet-4-6-1m", "claude-opus-5-5x", "claude-opus-5-55", "claude-opus-5-12345678x"]) expect(priceFor(DEFAULT_PRICES, id), id).toBeUndefined();
  });
  it("a name inside a longer word is not a match: what comes before must be the start, a dot or a slash", () => {
    expect(input("xclaude-opus-5")).toBeUndefined();
    expect(input("my-claude-opus-5")).toBeUndefined();
    expect(input("anthropic/claude-opus-5")).toBe(5);
    expect(input("anthropic.claude-opus-5")).toBe(5);
  });
  it("the longest valid name wins, and a shorter name that is only valid by accident does not (opus 5 inside opus 5.5 with a date)", () => {
    expect(input("claude-opus-5-5-20261101")).toBe(4);
    expect(input("claude-sonnet-5-5-v1:0")).toBe(2);
    expect(input("claude-sonnet-5-v1:0")).toBe(2);
  });
  it("the regional prefix is the first part of the id: a model that merely CONTAINS us. (focus., status., bonus.) is not raised", () => {
    const base = DEFAULT_PRICES["claude-sonnet-4-6"]!;
    for (const id of ["focus.anthropic.claude-sonnet-4-6-v1:0", "status.claude-sonnet-4-6", "bonus.us.anthropic.claude-sonnet-4-6-v1:0", "usa.anthropic.claude-sonnet-4-6-v1:0", "x.us.claude-sonnet-4-6"]) expect(priceFor(DEFAULT_PRICES, id), id).toEqual(base);
    expect(priceFor(DEFAULT_PRICES, "us.anthropic.claude-sonnet-4-6-v1:0")?.input).toBe(3.3);
    expect(priceFor(DEFAULT_PRICES, "arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-sonnet-4-6-v1:0")?.input).toBe(3.3); // the profile id after the last slash
  });
});

describe("ceilingPrice: what a model with no price is counted at", () => {
  it("each of the four prices is the highest of the table (the long-prompt prices too), so an unknown model is never cheaper than a known one", () => {
    expect(ceilingPrice(DEFAULT_PRICES)).toEqual({ input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 });
    expect(ceilingPrice({ a: { input: 1, output: 9, cacheRead: 0.5, cacheWrite: 1 }, b: { input: 4, output: 2, cacheRead: 0.1, cacheWrite: 3, longPrompt: { above: 10, input: 8, output: 2, cacheRead: 0.1, cacheWrite: 3 } } })).toEqual({ input: 8, output: 9, cacheRead: 0.5, cacheWrite: 3 });
  });
  it("an operator's dearer price raises it; an empty table gives zeros (nothing to count at)", () => {
    expect(ceilingPrice(parsePrices(JSON.stringify({ "big-model": { input: 20, output: 100, cacheRead: 2, cacheWrite: 25 } })))).toEqual({ input: 20, output: 100, cacheRead: 2, cacheWrite: 25 });
    expect(ceilingPrice({})).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  });
});

describe("a price that an operator set is used as it is", () => {
  it("TONOMAN_PRICES replaces a built-in price: a regional profile id is NOT raised by 10 percent for it; the built-in ones that stay are", () => {
    const table = parsePrices(JSON.stringify({ "claude-sonnet-4-6": { input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5 } }));
    expect(priceFor(table, "us.anthropic.claude-sonnet-4-6-v1:0")).toEqual({ input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5 });
    expect(priceFor(table, "us.anthropic.claude-haiku-4-5-v1:0")?.input).toBe(1.1);
  });
});

describe("costOf with a long-prompt tier", () => {
  const h = DEFAULT_PRICES["claude-haiku-5-5"]!;
  it("a prompt up to 100,000 tokens (input + cache reads + cache writes) is at the base price; over it, all of the call is at the higher price", () => {
    expect(costOf(usage(100_000, 1000), h)).toBeCloseTo((100_000 * 0.1 + 1000 * 0.5) / 1e6, 10);
    expect(costOf(usage(100_001, 1000), h)).toBeCloseTo((100_001 * 0.5 + 1000 * 2.5) / 1e6, 10);
    expect(costOf(usage(10_000, 0, 95_000, 0), h)).toBeCloseTo((10_000 * 0.5 + 95_000 * 0.05) / 1e6, 10); // the cache read counts toward the 100,000
  });
});

describe("priceFor", () => {
  const table: PriceTable = {
    "claude-haiku-4-5": { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
    "claude-haiku-4-5-special": { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
    "claude-sonnet-4-6": { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  };
  it("finds the model in an Anthropic id, a Bedrock id with a region prefix and a version, and a dated id", () => {
    for (const id of ["claude-haiku-4-5", "claude-haiku-4-5-20251001", "us.anthropic.claude-haiku-4-5-20251001-v1:0", "eu.anthropic.claude-haiku-4-5-20251001-v1:0", "anthropic.claude-haiku-4-5-20251001-v1:0"]) expect(priceFor(table, id)?.input, id).toBe(1);
    expect(priceFor(table, "us.anthropic.claude-sonnet-4-6-v1:0")?.output).toBe(15);
  });
  it("the longest name wins", () => {
    expect(priceFor(table, "claude-haiku-4-5-special-20260101")?.input).toBe(2);
  });
  it("an unknown model, or no model, has no price", () => {
    expect(priceFor(table, "claude-opus-9")).toBeUndefined();
    expect(priceFor(table, undefined)).toBeUndefined();
    expect(priceFor(table, "")).toBeUndefined();
  });
});

describe("costOf", () => {
  const p = { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 };
  it("is tokens times the price of a million, summed", () => {
    expect(costOf(usage(1000, 500), p)).toBeCloseTo(0.0035, 10);
    expect(costOf(usage(0, 0), p)).toBe(0);
    expect(costOf(usage(1_000_000, 1_000_000, 1_000_000, 1_000_000), p)).toBeCloseTo(1 + 5 + 0.1 + 1.25, 10);
  });
  it("counts cache reads and writes at their own prices", () => {
    expect(costOf(usage(0, 0, 2_000_000, 0), p)).toBeCloseTo(0.2, 10);
    expect(costOf(usage(0, 0, 0, 800_000), p)).toBeCloseTo(1.0, 10);
  });
});

describe("parsePrices (TONOMAN_PRICES)", () => {
  it("is merged over the defaults: it adds a model and replaces one", () => {
    const t = parsePrices(JSON.stringify({ "my-model": { input: 2, output: 4, cacheRead: 0, cacheWrite: 0 }, "claude-haiku-4-5": { input: 9, output: 9, cacheRead: 9, cacheWrite: 9 } }));
    expect(t["my-model"].output).toBe(4);
    expect(t["claude-haiku-4-5"].input).toBe(9);
    expect(t["claude-sonnet-4-6"]!.input).toBe(DEFAULT_PRICES["claude-sonnet-4-6"]!.input);
  });
  it("a cache price that is left out is the input price", () => {
    expect(parsePrices(JSON.stringify({ "m": { input: 2, output: 4 } })).m).toEqual({ input: 2, output: 4, cacheRead: 2, cacheWrite: 2 });
  });
  it("a price that is not a number, is negative, or is huge, stops the start", () => {
    for (const bad of ['{"m":{"input":"1","output":2}}', '{"m":{"input":-1,"output":2}}', '{"m":{"input":1}}', '{"m":{"input":1,"output":1e9}}', '{"m":5}', "[]", "nope", '{"":{"input":1,"output":1}}']) expect(() => parsePrices(bad), bad).toThrow();
  });
  it("no value gives the defaults", () => {
    expect(parsePrices(undefined)).toEqual(DEFAULT_PRICES);
  });
});
