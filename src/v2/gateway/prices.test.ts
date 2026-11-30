// One table of prices: model id (or the part of it that names the model) -> US dollars for a million tokens.
import { describe, it, expect } from "vitest";
import { costOf, DEFAULT_PRICES, DEFAULT_PRICES_WRITTEN, parsePrices, priceFor, type PriceTable } from "./prices";

const usage = (inputTokens: number, outputTokens: number, cacheReadTokens = 0, cacheWriteTokens = 0) => ({ inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens });

describe("the default table", () => {
  it("has Haiku 4.5 and Sonnet 4.6, and says when it was written and that it must be checked", () => {
    expect(Object.keys(DEFAULT_PRICES)).toEqual(expect.arrayContaining(["claude-haiku-4-5", "claude-sonnet-4-6"]));
    expect(DEFAULT_PRICES_WRITTEN).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    for (const p of Object.values(DEFAULT_PRICES)) for (const k of ["input", "output", "cacheRead", "cacheWrite"] as const) expect(p[k]).toBeGreaterThan(0);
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
    expect(t["claude-sonnet-4-6"].input).toBe(DEFAULT_PRICES["claude-sonnet-4-6"].input);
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
