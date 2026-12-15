// The calls from runtime-api to Cloud (docs/v2/contract.md, "Hop 2"). Every call goes out from here.
// Cloud never calls the runtime, so the runtime needs no inbound port.

export interface SyncAnswer {
  version: string;
  /** The roster as Cloud serves a worker; null when `since` is the current version. */
  roster: { agents: Array<{ guid: string } & Record<string, unknown>> } | null;
  items: Array<{ id: string; kind: "chat" | "teams" | "skill_run" | "trace_request" | "schedules_request" | "vault_changed" | "history_request" | "signin_request"; agentId: string | null; payload: Record<string, any>; createdAt: string }>;
}

/** A call Cloud refused or could not answer. `status` tells a refusal that will not change (404) from a fault that may pass (5xx). */
export class CloudError extends Error {
  constructor(readonly status: number, what: string) {
    super(`cloud ${what}: ${status}`);
    this.name = "CloudError";
  }
}

export class CloudClient {
  constructor(private readonly base: string, private readonly credential: string, private readonly fetchFn: typeof fetch = fetch) {}

  private async call<T>(method: string, path: string, body?: unknown, timeoutMs = 15_000, signal?: AbortSignal): Promise<T> {
    const r = await this.fetchFn(this.base.replace(/\/+$/, "") + path, {
      method,
      headers: { authorization: `Bearer ${this.credential}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: signal ?? AbortSignal.timeout(timeoutMs),
    });
    if (!r.ok) throw new CloudError(r.status, `${method} ${path}`);
    return (await r.json()) as T;
  }

  sync(since: string, waitSeconds: number, signal?: AbortSignal): Promise<SyncAnswer> {
    return this.call("GET", `/v1/runtime/sync?since=${encodeURIComponent(since)}&wait=${waitSeconds}`, undefined, (waitSeconds + 15) * 1000, signal);
  }
  ack(items: string[]): Promise<{ acked: number }> {
    return this.call("POST", "/v1/runtime/ack", { items });
  }
  events(agent: string, item: string, events: Array<{ seq: number; kind: string; body: unknown }>, conversation?: string): Promise<unknown> {
    return this.call("POST", "/v1/runtime/events", { agent, item, conversation, events });
  }
  runs(runs: unknown[]): Promise<unknown> {
    return this.call("POST", "/v1/runtime/runs", { runs });
  }
  trace(requestId: string, trace: unknown): Promise<unknown> {
    return this.call("POST", `/v1/runtime/traces/${encodeURIComponent(requestId)}`, trace);
  }
  /** The answer to a `history_request` (the history of a Hub chat): once, and Cloud keeps no copy. */
  history(requestId: string, answer: unknown): Promise<unknown> {
    return this.call("POST", `/v1/runtime/history/${encodeURIComponent(requestId)}`, answer);
  }
  /** The answer to a `signin_request` (a sign-in from the Hub's page): once, and Cloud keeps no copy. */
  signIn(requestId: string, answer: unknown): Promise<unknown> {
    return this.call("POST", `/v1/runtime/signin/${encodeURIComponent(requestId)}`, answer);
  }
  /** A turn or a skill run has ended: Cloud refuses its turn token from now on. */
  endTurn(workId: string): Promise<unknown> {
    return this.call("POST", `/v1/runtime/turns/${encodeURIComponent(workId)}/end`, {});
  }
  /** One secret of one agent of this pool, sealed by Cloud (an agent's Claude login: `claude.login:<agent>[:<person>]`). Null when none is stored. Pool credential.
   *  The value never goes into an error: a refusal says only its status. */
  async agentSecret(agent: string, ref: string): Promise<string | null> {
    try {
      const a = await this.call<{ value?: unknown }>("GET", `/v1/system/agents/${encodeURIComponent(agent)}/secrets/${encodeURIComponent(ref)}`);
      return typeof a.value === "string" ? a.value : null;
    } catch (e) {
      if (e instanceof CloudError && e.status === 404) return null;
      throw e;
    }
  }
  /** Stores (or replaces) one secret of one agent of this pool. Cloud seals it and answers without the value. Pool credential. */
  putAgentSecret(agent: string, ref: string, value: string): Promise<unknown> {
    return this.call("PUT", `/v1/system/agents/${encodeURIComponent(agent)}/secrets/${encodeURIComponent(ref)}`, { value });
  }
  /** The index of a vault that the refresh worked out (the map, the topics, the graph). Pool credential. */
  putIndex(vaultId: string, index: unknown): Promise<unknown> {
    return this.call("PUT", `/v1/system/brains/${encodeURIComponent(vaultId)}/index`, index);
  }
  /** The values of `registry:` refs of this pool's agents. A value is null when Cloud does not resolve it; it never says why. */
  resolveSecrets(refs: Array<{ agent: string; ref: string }>): Promise<{ values: Array<{ agent: string; ref: string; value: string | null }> }> {
    return this.call("POST", "/v1/runtime/secrets/resolve", { refs });
  }
  heartbeat(h: { version: string; workers: number; queued: number; running: number; freeSlots: number }): Promise<unknown> {
    return this.call("PUT", "/v1/pool/heartbeat", h);
  }
}

/** Exchanges a one-time enrolment token for the pool's Cloud credential (shown once). */
export interface EnrolAnswer {
  credential: string;
  /** Cloud's id of the pool. A turn token names this pool, not the runtime's own pool name. */
  cloudPoolId?: string;
  /** The key the pool signs turn tokens with (64 hex characters). Absent when Cloud has no turn-key secret. */
  turnKey?: string;
}

export async function enrol(base: string, token: string, version: string, fetchFn: typeof fetch = fetch): Promise<EnrolAnswer> {
  const r = await fetchFn(base.replace(/\/+$/, "") + "/v1/pool/enrol", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token, version }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!r.ok) throw new Error(`cloud enrol: ${r.status}`);
  const a = (await r.json()) as { credential: string; pool?: { id?: string }; turnKey?: string };
  return { credential: a.credential, ...(typeof a.pool?.id === "string" ? { cloudPoolId: a.pool.id } : {}), ...(typeof a.turnKey === "string" ? { turnKey: a.turnKey } : {}) };
}
