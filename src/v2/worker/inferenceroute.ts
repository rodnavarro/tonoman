// How an agent's turn reaches a model: its inference route (Cloud's per-agent "Thinks with", second-brain#613).
// PURE. No I/O.
//
//   seat           a Claude login (the agent's, or each person's): today's behaviour, and the only route with a login gate.
//   bedrock        AWS Bedrock, through the gateway: the runtime's own AWS role, or the route's keys, in the route's region.
//   anthropic_key  an Anthropic API key kept in Cloud's registry.
//   endpoint       an https endpoint (a gateway such as LiteLLM) with an optional key.
//
// A route other than `seat` needs no sign-in: nobody is asked to log in, whoever speaks. The model is the route's own model id.

export type Route = "seat" | "bedrock" | "anthropic_key" | "endpoint";
export const ROUTES: readonly Route[] = ["seat", "bedrock", "anthropic_key", "endpoint"];

/** The route of an agent as the roster carries it. A value this code does not know is the seat: the old behaviour, never a silent new one. */
export function routeOf(a: { inference_route?: string | null }): Route {
  return (ROUTES as readonly string[]).includes(a.inference_route ?? "") ? (a.inference_route as Route) : "seat";
}

/** Whether a turn of this agent needs a Claude login at all. Only the seat does. An agent on the seat of a pool whose operator set
 *  `TONOMAN_GATEWAY_SERVES_LOGINS` is also asked nothing (the older, pool-wide switch, kept for a roster that has no route). */
export function needsLogin(a: { inference_route?: string | null; inference_provider?: string | null }, poolServesLogins = false): boolean {
  if (routeOf(a) !== "seat") return false;
  return !poolServesLogins;
}

/** PURE: the registry refs a route needs, by kind, that the roster says are set. A pair of AWS keys counts only whole. */
export function routeKeys(
  a: { inference_route?: string | null; inference_secret_refs?: Record<string, string> | null },
): { apiKey?: string; awsAccessKeyId?: string; awsSecretAccessKey?: string; endpointKey?: string } {
  const refs = a.inference_secret_refs ?? {};
  switch (routeOf(a)) {
    case "anthropic_key":
      return refs["api-key"] ? { apiKey: refs["api-key"] } : {};
    case "bedrock":
      return refs["aws-access-key-id"] && refs["aws-secret-access-key"] ? { awsAccessKeyId: refs["aws-access-key-id"], awsSecretAccessKey: refs["aws-secret-access-key"] } : {};
    case "endpoint":
      return refs["key"] ? { endpointKey: refs["key"] } : {};
    default:
      return {};
  }
}

/** Why a route cannot run a turn yet, or undefined when it can. A route that cannot run is told in words, never tried and failed. */
export function routeProblem(a: { inference_route?: string | null; inference_settings?: Record<string, string> | null; inference_secret_refs?: Record<string, string> | null }): string | undefined {
  const route = routeOf(a);
  const s = a.inference_settings ?? {};
  const refs = a.inference_secret_refs ?? {};
  if (route === "anthropic_key" && !refs["api-key"]) return "its Anthropic API key is not set";
  if (route === "bedrock" && Boolean(refs["aws-access-key-id"]) !== Boolean(refs["aws-secret-access-key"])) return "its AWS keys are only half set: save both, or none";
  if (route === "bedrock" && !s.region) return "its AWS region is not set";
  if (route === "endpoint" && !/^https:\/\//.test(s.url ?? "")) return "its endpoint URL is not set";
  return undefined;
}

/** PURE: which gateway family a turn uses (what the harness is given, see harnessenv.ts). An agent on Bedrock uses the Bedrock path; an agent on an Anthropic key or an
 *  endpoint uses the Anthropic path (the gateway sends it to the agent's own key or URL). An agent whose roster SAYS `seat` uses its Claude login, whatever its pool's own
 *  inference is: the Hub's choice wins over the pool's default (second-brain#628). A roster that names no route keeps its pool's own inference. */
export function inferenceFamily<T extends string>(route: string | null | undefined, pool: T): T | "bedrock" | "anthropic" | "subscription" {
  if (route === "seat") return "subscription";
  switch (routeOf({ inference_route: route })) {
    case "bedrock":
      return "bedrock";
    case "anthropic_key":
    case "endpoint":
      return "anthropic";
    default:
      return pool;
  }
}

/** PURE: what to tell a person whose agent's route cannot run yet. One plain sentence, who can fix it, and where. */
export function routeProblemNotice(problem: string): string {
  return `\u26a0\ufe0f I can't answer yet: ${problem.replace(/[.\s]+$/, "")}. Ask whoever manages me to fix it in the Hub (my page, Thinks with).`;
}
