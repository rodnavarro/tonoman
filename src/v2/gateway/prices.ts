// One table of prices for the cost of a model call: the part of a model id that names the model -> US dollars for a million tokens.
// A cost is worked out when a call is recorded and stored with the call, so a change of price never rewrites what was recorded.
import type { Usage } from "./usage";

export interface Price {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}
export type PriceTable = Record<string, Price>;

/**
 * The prices that are built in. They come from a web search on this date (secondary sources) and are NOT checked against the price
 * page of AWS: VERIFY THEM AGAINST THE AWS BEDROCK PRICE PAGE before the numbers are used for money. `TONOMAN_PRICES` replaces any of them.
 *  - Haiku 4.5: input 1, output 5, cache read 0.10, cache write (5 minutes) 1.25. A 1-hour cache write (2) is not counted.
 *  - Sonnet 4.6: input 3 and output 15 were found. The cache prices are DERIVED from the usual multipliers (read 0.1 times, 5-minute write
 *    1.25 times the input price), not found. A calculator lists 3.30 and 16.50 for the US cross-region profile `us.anthropic.claude-sonnet-4-6`
 *    (a possible regional premium of 10%): UNVERIFIED. These are base rates.
 */
export const DEFAULT_PRICES_WRITTEN = "2026-11-29";
export const DEFAULT_PRICES: PriceTable = {
  "claude-haiku-4-5": { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
  "claude-sonnet-4-6": { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
};

/** The price of a model: the longest name of the table that is in the model id. An id with a region, a vendor and a version (`us.anthropic.claude-haiku-4-5-20251001-v1:0`) works. */
export function priceFor(table: PriceTable, model: string | undefined): Price | undefined {
  if (!model) return undefined;
  let best: string | undefined;
  for (const name of Object.keys(table)) if (model.includes(name) && (!best || name.length > best.length)) best = name;
  return best ? table[best] : undefined;
}

/** PURE: the cost in dollars of a usage at a price. */
export function costOf(u: Usage, p: Price): number {
  return (u.inputTokens * p.input + u.outputTokens * p.output + u.cacheReadTokens * p.cacheRead + u.cacheWriteTokens * p.cacheWrite) / 1_000_000;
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
