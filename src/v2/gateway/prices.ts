// One table of prices for the cost of a model call: the part of a model id that names the model -> US dollars for a million tokens.
// A cost is worked out when a call is recorded and stored with the call, so a change of price never rewrites what was recorded.
import type { Usage } from "./usage";

export interface Price {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** A higher price for a long prompt (Haiku 5.5): when all the input of a call (input, cache reads and cache writes) is over `above` tokens, the whole call is at this price. */
  longPrompt?: { above: number; input: number; output: number; cacheRead: number; cacheWrite: number };
}
export type PriceTable = Record<string, Price>;

/**
 * The prices that are built in: Anthropic's own price page, https://platform.claude.com/docs/en/about-claude/pricing, read on 2026-12-01 (it shows no date of its own).
 * US dollars for a million tokens, the global rate; a cache write is the 5-minute one (1.25 times the input price; a 1-hour write, 2 times, is not counted).
 * A cache read is 0.1 times the input price, except 0.05 times (Opus 5.5, Sonnet 5.5) and 0.025 times (Fable 5.1, 5.2) as the page says.
 *  - Bedrock regional and cross-region profiles (`us.`, `eu.`, ...) cost 10 percent more than the global rate: the page says so for Bedrock, and `priceFor` adds it. The AWS price page itself
 *    could not be read on 2026-12-01 (its tables are filled in by script), so Bedrock's own numbers are NOT checked against it. It also says that from 2026-10-07 the cache read of Sonnet 5.5 on Bedrock
 *    is 50 percent lower than before, with no number: the table keeps Anthropic's 0.10, which can only overstate the cost. VERIFY AGAINST AWS before the numbers are used for money.
 *  - Models that are not here have no price: the call is counted at the highest price of the table (`ceilingPrice`) and recorded with `price_unknown`, so a new model id never passes a dollar budget at 0. Mythos (limited availability) and the retired Opus 4.1 and 4, Sonnet 4 are left out.
 *  - The API's `inference_geo` (US-only, 1.1 times) is not used by the gateway and is not counted.
 * `TONOMAN_PRICES` replaces any of them.
 */
export const DEFAULT_PRICES_WRITTEN = "2026-12-01";
const flat = (input: number, cacheReadMultiplier = 0.1): Price => ({ input, output: input * 5, cacheRead: round(input * cacheReadMultiplier), cacheWrite: round(input * 1.25) });
export const DEFAULT_PRICES: PriceTable = {
  "claude-fable-5-2": flat(8, 0.025),
  "claude-fable-5-1": flat(10, 0.025),
  "claude-fable-5": flat(10),
  "claude-opus-5-5": flat(4, 0.05),
  "claude-opus-5": flat(5),
  "claude-opus-4-8": flat(5),
  "claude-opus-4-7": flat(5),
  "claude-opus-4-6": flat(5),
  "claude-opus-4-5": flat(5),
  "claude-sonnet-5-5": flat(2, 0.05),
  "claude-sonnet-5": flat(2),
  "claude-sonnet-4-6": flat(3),
  "claude-sonnet-4-5": flat(3),
  "claude-haiku-5-5": { ...flat(0.1), longPrompt: { above: 100_000, ...flat(0.5) } },
  "claude-haiku-4-5": flat(1),
};

/** A price is rounded so that 1.25 times 0.1 is 0.125 and not 0.12500000000000003. */
function round(n: number): number {
  return Math.round(n * 1e9) / 1e9;
}

/** A Bedrock regional or cross-region inference profile id (`us.anthropic.claude-...`). The global profile (`global.`) and a plain model id are not. */
const REGIONAL_PROFILE = /^(us|eu|apac|au|jp|ca)\./;
const REGIONAL_PREMIUM = 1.1;

/** What may follow the name of a model in an id: nothing, a date (`-20251001`), a version (`-v1`, `-v1:0`), or `:` or `@` and a suffix of the platform. Anything else (`-6`, `-fast`, `-1m`) is another model. */
const AFTER_NAME = /^(-\d{8})?(-v\d+)?([:@][A-Za-z0-9._-]*)?$/;

/** Whether `name` is in the model id on both boundaries: the id starts there or the character before is `.` or `/`, and what follows is allowed. */
function namedIn(model: string, name: string): boolean {
  for (let i = model.indexOf(name); i !== -1; i = model.indexOf(name, i + 1)) {
    const before = i === 0 ? "" : model[i - 1]!;
    if ((before === "" || before === "." || before === "/") && AFTER_NAME.test(model.slice(i + name.length))) return true;
  }
  return false;
}

/** The price of a model: the longest name of the table that is in the model id, on a boundary (`claude-opus-5-6` is not Opus 5; a model with no price here is counted at the ceiling by the gateway). An id with a region, a vendor and a version (`us.anthropic.claude-haiku-4-5-20251001-v1:0`) works, and a regional profile costs 10 percent more. */
export function priceFor(table: PriceTable, model: string | undefined): Price | undefined {
  if (!model) return undefined;
  let best: string | undefined;
  for (const name of Object.keys(table)) if (namedIn(model, name) && (!best || name.length > best.length)) best = name;
  if (!best) return undefined;
  const p = table[best]!;
  // The premium is Anthropic's for the built-in prices only: a price that an operator set (`TONOMAN_PRICES`) is used as it is.
  if (!REGIONAL_PROFILE.test(model.slice(model.lastIndexOf("/") + 1)) || p !== DEFAULT_PRICES[best]) return p;
  const up = (n: number) => round(n * REGIONAL_PREMIUM);
  return {
    input: up(p.input), output: up(p.output), cacheRead: up(p.cacheRead), cacheWrite: up(p.cacheWrite),
    ...(p.longPrompt ? { longPrompt: { above: p.longPrompt.above, input: up(p.longPrompt.input), output: up(p.longPrompt.output), cacheRead: up(p.longPrompt.cacheRead), cacheWrite: up(p.longPrompt.cacheWrite) } } : {}),
  };
}

/** PURE: the cost in dollars of a usage at a price (the long-prompt price when all the input of the call is over the limit). */
export function costOf(u: Usage, p: Price): number {
  const prompt = u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens;
  const q = p.longPrompt && prompt > p.longPrompt.above ? p.longPrompt : p;
  return (u.inputTokens * q.input + u.outputTokens * q.output + u.cacheReadTokens * q.cacheRead + u.cacheWriteTokens * q.cacheWrite) / 1_000_000;
}

/** The price that a model with NO price is counted at: the highest of the table for each of the four prices (the long-prompt ones too). A new model id is never counted at 0, which would let it pass a dollar budget; the call is flagged `price_unknown`. */
export function ceilingPrice(table: PriceTable): Price {
  const out: Price = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const p of Object.values(table)) {
    for (const q of [p, p.longPrompt]) {
      if (!q) continue;
      for (const k of ["input", "output", "cacheRead", "cacheWrite"] as const) out[k] = Math.max(out[k], q[k]);
    }
  }
  return out;
}

const MAX_PRICE = 1000; // dollars for a million tokens: a bigger number is a mistake

/** Reads TONOMAN_PRICES (JSON) over the defaults. A cache price that is left out is the input price. Throws on a bad value, so a bad config stops the start. */
export function parsePrices(json: string | undefined): PriceTable {
  const table: PriceTable = { ...DEFAULT_PRICES };
  if (!json) return table;
  const raw = JSON.parse(json) as Record<string, Partial<Price>>;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("TONOMAN_PRICES must be a JSON object");
  const ok = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= MAX_PRICE;
  for (const [name, p] of Object.entries(raw)) {
    if (!name) throw new Error("TONOMAN_PRICES: a model name is empty");
    if (!p || typeof p !== "object" || !ok(p.input) || !ok(p.output)) throw new Error(`TONOMAN_PRICES: "${name}" needs numbers for input and output (0 to ${MAX_PRICE})`);
    for (const k of ["cacheRead", "cacheWrite"] as const) if (p[k] !== undefined && !ok(p[k])) throw new Error(`TONOMAN_PRICES: "${name}.${k}" is not a valid number`);
    table[name] = { input: p.input, output: p.output, cacheRead: p.cacheRead ?? p.input, cacheWrite: p.cacheWrite ?? p.input };
  }
  return table;
}
