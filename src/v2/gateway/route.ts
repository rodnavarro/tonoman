// The route of one work item's agent, for the gateway (Cloud's per-agent "Thinks with", second-brain#613).
//
// The roster entry of a Cloud agent says how it thinks: `inferenceRoute`, `inferenceSettings` and `inferenceSecretRefs` (refs, never values). runtime-api reads the
// values of the refs from Cloud with the pool's own credential (cloud/refs.ts), keeps them in memory for a short time, and gives them to the gateway for the calls of
// that agent's work items. The worker and the harness never see a key. A value is never written to the database, a log, a record or an event.
import type { Pool } from "pg";
import type { RegistryRefs } from "../cloud/refs";
import { routeKeys, routeOf, routeProblem } from "../worker/inferenceroute";
import type { GatewayRoute } from "./gateway";

/** The part of a Cloud roster entry that decides the route. */
export interface RouteEntry {
  inferenceRoute?: string | null;
  inferenceSettings?: Record<string, string> | null;
  inferenceSecretRefs?: Record<string, string> | null;
}

/** The registry refs of an entry's keys, as the `registry:` names Cloud resolves. */
export function keyRefsOf(entry: RouteEntry): string[] {
  const k = routeKeys({ inference_route: entry.inferenceRoute, inference_secret_refs: entry.inferenceSecretRefs });
  return Object.values(k).map((ref) => `registry:${ref}`);
}

/**
 * PURE: the gateway route of an entry, given the values Cloud resolved (by `registry:` name). Nothing for the seat, and nothing for an entry that has no route:
 * the pool's own settings stay. A route that cannot run gives `refused` and says why in words.
 */
export function gatewayRouteOf(entry: RouteEntry, values: ReadonlyMap<string, string>): GatewayRoute | undefined {
  const a = { inference_route: entry.inferenceRoute, inference_settings: entry.inferenceSettings, inference_secret_refs: entry.inferenceSecretRefs };
  const route = routeOf(a);
  if (route === "seat") return undefined;
  const problem = routeProblem(a);
  if (problem) return { kind: "refused", why: `This agent cannot think yet: ${problem}.` };
  const k = routeKeys(a);
  const value = (ref?: string): string | undefined => (ref ? values.get(`registry:${ref}`) || undefined : undefined);
  const s = entry.inferenceSettings ?? {};
  if (route === "bedrock") {
    if (k.awsAccessKeyId) {
      const id = value(k.awsAccessKeyId);
      const secret = value(k.awsSecretAccessKey);
      if (!id || !secret) return { kind: "refused", why: "This agent cannot think yet: its AWS keys could not be read from the registry." };
      return { kind: "bedrock", region: s.region!, credentials: { accessKeyId: id, secretAccessKey: secret } };
    }
    return { kind: "bedrock", region: s.region! };
  }
  if (route === "anthropic_key") {
    const key = value(k.apiKey);
    return key ? { kind: "anthropic", apiKey: key } : { kind: "refused", why: "This agent cannot think yet: its Anthropic API key could not be read from the registry." };
  }
  // endpoint
  if (k.endpointKey) {
    const key = value(k.endpointKey);
    return key ? { kind: "endpoint", url: s.url!, key } : { kind: "refused", why: "This agent cannot think yet: its endpoint key could not be read from the registry." };
  }
  return { kind: "endpoint", url: s.url! };
}

/** What a work item's agent is, from the database: its pool and its roster entry, or nothing (a file agent, a job, a work item with no agent). */
async function entryOfWork(db: Pool, workId: string): Promise<{ pool: string; agent: string; entry: RouteEntry & { model?: string } } | undefined> {
  const w = (await db.query("SELECT pool_id, payload->>'agent' AS agent FROM work WHERE id = $1", [workId])).rows[0] as { pool_id: string; agent: string | null } | undefined;
  if (!w?.agent) return undefined;
  const a = (await db.query("SELECT source, config FROM agent WHERE id = $1 AND pool_id = $2", [w.agent, w.pool_id])).rows[0] as { source: string; config: unknown } | undefined;
  if (!a || a.source !== "cloud" || !a.config || typeof a.config !== "object") return undefined;
  return { pool: w.pool_id, agent: w.agent, entry: a.config as RouteEntry & { model?: string } };
}

/** The gateway's `routeOf`: finds the work item's agent and its route, and reads the keys of the route from Cloud (only if there are any). Never throws: the gateway
 *  treats a failure as "no route" and the pool's own settings apply. */
export function routeOfWork(db: Pool, refs: Pick<RegistryRefs, "valuesOf"> | undefined): (workId: string) => Promise<GatewayRoute | undefined> {
  return async (workId) => {
    const found = await entryOfWork(db, workId);
    if (!found) return undefined;
    if (routeOf({ inference_route: found.entry.inferenceRoute }) === "seat") return undefined;
    const wanted = keyRefsOf(found.entry);
    const values = wanted.length && refs ? await refs.valuesOf(found.pool, found.agent, wanted) : new Map<string, string>();
    return gatewayRouteOf(found.entry, values);
  };
}

/** What a turn's claim carries about the route (the worker picks the gateway family and the model from it; never a key): `route` when the agent has one of its own
 *  (not the seat), the route's model, and a sentence when the route cannot run. Nothing for the seat. */
export async function turnRouteOf(db: Pool, workId: string): Promise<{ route?: string; model?: string; routeProblem?: string; signInUrl?: string }> {
  const found = await entryOfWork(db, workId).catch(() => undefined);
  if (!found) return {};
  // Where a person signs this agent in to Claude, when Cloud serves a page for it (second-brain#626): an https address only. Whatever the route is, it is for the seat's failure reply.
  const url = (found.entry as { signInUrl?: unknown }).signInUrl;
  const signInUrl = typeof url === "string" && /^https:\/\/[^\s<>"'`]+$/.test(url) ? { signInUrl: url } : {};
  const route = routeOf({ inference_route: found.entry.inferenceRoute });
  // The claim names the seat when the roster names it (a roster with no route says nothing and keeps its pool's inference): the Hub's choice wins over the pool's default.
  if (route === "seat") return { ...(found.entry.inferenceRoute === "seat" ? { route } : {}), ...signInUrl };
  const problem = routeProblem({ inference_route: found.entry.inferenceRoute, inference_settings: found.entry.inferenceSettings, inference_secret_refs: found.entry.inferenceSecretRefs });
  return { route, ...(found.entry.model ? { model: found.entry.model } : {}), ...(problem ? { routeProblem: problem } : {}), ...signInUrl };
}
