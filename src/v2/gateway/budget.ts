// Budgets of the gateway (docs/v2/contract.md, "Budgets"). A budget is a SOFT limit for an agent and for each person of an agent, for a day and
// for a month (UTC), in US dollars or in tokens. It comes from the config of the runtime only: `agents[].budget`, or the default
// `TONOMAN_BUDGET_DEFAULT`. Nothing in a request can set, raise or reset it. A call that is over a limit is refused BEFORE it goes upstream.
//
// Soft: the spent amount comes from the rows of `gateway_call`, which are written when a call ends. Calls that run at the same time can
// pass the limit together, by the cost of those calls, and a number that is up to `cacheMs` old is used.
export type Unit = "usd" | "tokens";
export interface Limits {
  day?: number;
  month?: number;
}
export interface Budget {
  unit?: Unit;
  /** What an agent may use in all. */
  perAgent?: Limits;
  /** What one person may use of this agent. */
  perUser?: Limits;
}
export interface Spent {
  usd: number;
  /** Input plus output tokens. */
  tokens: number;
  /** How many of the calls were of a model with no price (counted at the highest price of the table): the money is an upper bound for them. */
  unpriced?: number;
}
export interface Refusal {
  scope: "agent" | "user";
  period: "day" | "month";
  unit: Unit;
  limit: number;
  spent: number;
  resetAt: Date;
  /** How many of the calls in `spent` were of a model with no price (counted at the ceiling). For the log and the Hub; not in the answer to the caller. */
  unpriced?: number;
}

const KNOWN = new Set(["unit", "perAgent", "perUser"]);
const okNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

function parseLimits(v: unknown, where: string): Limits {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`${where} must be an object with day and month`);
  const out: Limits = {};
  for (const [k, n] of Object.entries(v)) {
    if (k !== "day" && k !== "month") throw new Error(`${where}: "${k}" is not a period (day or month)`);
    if (!okNumber(n)) throw new Error(`${where}.${k} must be a number, 0 or more`);
    out[k] = n;
  }
  return out;
}

/** Checks a budget of the config. Throws a message that names `where`, so a bad config stops the start. */
export function parseBudget(v: unknown, where: string): Budget {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`${where} must be an object`);
  const o = v as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!KNOWN.has(k)) throw new Error(`${where}: "${k}" is not known (unit, perAgent, perUser)`);
  if (o.unit !== undefined && o.unit !== "usd" && o.unit !== "tokens") throw new Error(`${where}.unit must be "usd" or "tokens"`);
  const b: Budget = { unit: (o.unit as Unit | undefined) ?? "usd" };
  if (o.perAgent !== undefined) b.perAgent = parseLimits(o.perAgent, `${where}.perAgent`);
  if (o.perUser !== undefined) b.perUser = parseLimits(o.perUser, `${where}.perUser`);
  return b;
}

/** The agent's own fields win over the default, field by field. */
export function mergeBudget(def: Budget | undefined, own: Budget | undefined): Budget | undefined {
  if (!def && !own) return undefined;
  const out: Budget = { unit: own?.unit ?? def?.unit ?? "usd" };
  const perAgent = { ...def?.perAgent, ...own?.perAgent };
  const perUser = { ...def?.perUser, ...own?.perUser };
  if (Object.keys(perAgent).length) out.perAgent = perAgent;
  if (Object.keys(perUser).length) out.perUser = perUser;
  return out;
}

/** The start of the day or the month that contains `now`, in UTC. */
export function periodStart(now: Date, period: "day" | "month"): Date {
  return period === "day" ? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())) : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}
/** When the day or the month that contains `now` ends, in UTC. */
export function resetAt(now: Date, period: "day" | "month"): Date {
  return period === "day" ? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)) : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
}

export interface GuardOptions {
  /** The budget the agent's own config names, or undefined. */
  budgetOf(agent: string): Promise<Budget | undefined>;
  /** What the agent (and the person, when named) spent since `since`. */
  spent(q: { agent: string; user?: string; since: Date }): Promise<Spent>;
  defaultBudget?: Budget;
  now?: () => Date;
  /** How long a number of `spent` is used again, in ms. Default 5000. */
  cacheMs?: number;
}

/** `TONOMAN_AGENT_BUDGETS`: `{"<agent id>": a budget}`, the budget of NAMED agents, set in the runtime's environment. A Cloud agent's config comes from Cloud and cannot carry a budget; this is how one agent
 *  (a test agent, say) gets a small budget without a default for every agent. A bad value stops the start, and the message names the agent. */
export function parseAgentBudgets(raw: string | undefined, where: string): Record<string, Budget> {
  if (!raw) return {};
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    throw new Error(`${where} is not JSON`);
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`${where} must be an object of agent id to budget`);
  const out: Record<string, Budget> = {};
  for (const [id, b] of Object.entries(v as Record<string, unknown>)) {
    if (!id) throw new Error(`${where}: an agent id is empty`);
    out[id] = parseBudget(b, `${where}: agent "${id}" budget`);
  }
  return out;
}

/** The budget of an agent: the one named in the environment when there is one (it wins), else what `base` gives. No default is added for any other agent. */
export function withAgentBudgets(base: (agent: string) => Promise<Budget | undefined>, named: Record<string, Budget>): (agent: string) => Promise<Budget | undefined> {
  return async (agent) => (Object.hasOwn(named, agent) ? named[agent] : base(agent));
}

/** Answers null when the call may go on, or the limit that it has passed. Never throws: a budget is soft. */
export function makeBudgetGuard(o: GuardOptions): (who: { agent?: string; user?: string }) => Promise<Refusal | null> {
  const now = o.now ?? (() => new Date());
  const cacheMs = o.cacheMs ?? 5000;
  const cache = new Map<string, { at: number; value: Spent }>();
  const spentCached = async (agent: string, user: string | undefined, period: "day" | "month", at: Date): Promise<Spent> => {
    const key = `${agent}|${user ?? ""}|${period}|${periodStart(at, period).getTime()}`;
    const hit = cache.get(key);
    if (hit && at.getTime() - hit.at < cacheMs) return hit.value;
    const value = await o.spent({ agent, user, since: periodStart(at, period) });
    cache.set(key, { at: at.getTime(), value });
    if (cache.size > 5000) cache.clear();
    return value;
  };
  return async ({ agent, user }) => {
    if (!agent) return null;
    try {
      const budget = mergeBudget(o.defaultBudget, await o.budgetOf(agent));
      if (!budget) return null;
      const at = now();
      const unit = budget.unit ?? "usd";
      const amount = (s: Spent) => (unit === "usd" ? s.usd : s.tokens);
      const checks: { scope: "agent" | "user"; limits?: Limits; user?: string }[] = [{ scope: "agent", limits: budget.perAgent }];
      if (user) checks.push({ scope: "user", limits: budget.perUser, user });
      for (const c of checks) {
        for (const period of ["day", "month"] as const) {
          const limit = c.limits?.[period];
          if (limit === undefined) continue;
          const sum = await spentCached(agent, c.user, period, at);
          const spent = amount(sum);
          if (spent >= limit) return { scope: c.scope, period, unit, limit, spent, resetAt: resetAt(at, period), ...(sum.unpriced ? { unpriced: sum.unpriced } : {}) };
        }
      }
      return null;
    } catch {
      return null;
    }
  };
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** The body of the refusal: the shape of an Anthropic error, with a message for the person. The limit and the spent amount are not in it. */
export function refusalBody(r: Refusal): { type: "error"; error: { type: "budget_exceeded"; message: string } } {
  const who = r.scope === "agent" ? "This agent has" : "You have";
  const span = r.period === "day" ? "today" : "this month";
  const withAgent = r.scope === "user" ? " with this agent" : "";
  const when = r.period === "day" ? "at 00:00 UTC" : `on 1 ${MONTHS[r.resetAt.getUTCMonth()]}, 00:00 UTC`;
  const subject = r.scope === "agent" ? "It" : "It";
  return { type: "error", error: { type: "budget_exceeded", message: `${who} used ${r.scope === "agent" ? "its" : "your"} budget for ${span}${withAgent}. ${subject} can be used again ${when}.` } };
}
