// The worker's side of Tonoman Cloud's connection routes for a turn (Cloud's design "turn routes for the CLI", item 1; docs/v2/contract.md, "Connections of a turn").
//   GET  /v1/turn/connections?kind=plaud|google|ics       the logins this person may use here
//   POST /v1/turn/connections/:kind/:alias/access-token   a short-lived access token for one of them (Cloud refreshes it; no refresh token, no secret reference)
//   GET  /v1/turn/connections/ics/:alias/feed             an ics calendar's text (the feed address is a secret that stays in Cloud)
// The credential is the turn token, and only that: the worker holds no pool credential and no secret reference. A login that does not exist or is not this person's is the same 404.

export interface Connection {
  kind: string;
  alias: string;
  label: string;
  scope: "mine" | "shared";
  status: string;
}
export interface AccessToken {
  accessToken: string;
  /** When it stops working, in milliseconds; null when Cloud does not know. */
  expiresAt: number | null;
  /** Plaud only (a token-file login, not OAuth): the stored token set WITHOUT its refresh token (a captured bearer: the bearer and the app headers). Cloud refreshes; the worker never holds a refresh token. */
  token?: Record<string, unknown>;
}

/** A stored token set without anything that looks like a refresh token (whatever its spelling): the worker never keeps one. */
export function withoutRefresh(token: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(token).filter(([k]) => !/refresh/i.test(k)));
}

export function createConnections(o: { apiUrl: string | (() => string); fetchFn?: typeof fetch; timeoutMs?: number }) {
  const f = o.fetchFn ?? fetch;
  const call = async (token: string, method: string, path: string): Promise<{ status: number; text: string }> => {
    const base = (typeof o.apiUrl === "function" ? o.apiUrl() : o.apiUrl).replace(/\/+$/, "");
    if (!base) throw new Error("Tonoman Cloud is not set for this worker");
    try {
      const r = await f(base + path, { method, headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(o.timeoutMs ?? 20_000) });
      return { status: r.status, text: await r.text() };
    } catch {
      throw new Error("Tonoman Cloud could not be reached just now");
    }
  };
  const failed = (status: number): Error =>
    status === 409 ? new Error("login_expired: this login has expired and must be connected again") : status === 401 || status === 403 ? new Error("Tonoman Cloud says this turn is not allowed to use that connection") : new Error(`Tonoman Cloud answered ${status} for a connection`);
  return {
    async list(token: string, kind: string): Promise<Connection[]> {
      const r = await call(token, "GET", `/v1/turn/connections?kind=${encodeURIComponent(kind)}`);
      if (r.status === 404) return [];
      if (r.status !== 200) throw failed(r.status);
      const j = JSON.parse(r.text || "{}") as { connections?: Connection[] };
      return (j.connections ?? []).map((c) => ({ kind: c.kind, alias: c.alias, label: c.label, scope: c.scope, status: c.status }));
    },
    async accessToken(token: string, kind: string, alias: string): Promise<AccessToken | undefined> {
      const r = await call(token, "POST", `/v1/turn/connections/${encodeURIComponent(kind)}/${encodeURIComponent(alias)}/access-token`);
      if (r.status === 404) return undefined;
      if (r.status !== 200) throw failed(r.status);
      const j = JSON.parse(r.text || "{}") as { accessToken?: unknown; expiresAt?: unknown; token?: unknown };
      if (typeof j.accessToken !== "string" || !j.accessToken) throw new Error("Tonoman Cloud gave no access token for that connection");
      // never kept, even if it were sent
      const stored = j.token && typeof j.token === "object" && !Array.isArray(j.token) ? withoutRefresh(j.token as Record<string, unknown>) : undefined;
      return { accessToken: j.accessToken, expiresAt: typeof j.expiresAt === "number" ? j.expiresAt : null, ...(stored ? { token: stored } : {}) };
    },
    async icsFeed(token: string, alias: string): Promise<string | undefined> {
      const r = await call(token, "GET", `/v1/turn/connections/ics/${encodeURIComponent(alias)}/feed`);
      if (r.status === 404) return undefined;
      if (r.status !== 200) throw failed(r.status);
      return r.text;
    },
  };
}
