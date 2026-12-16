import { describe, expect, it } from "vitest";
import { CloudClient, CloudError } from "./client";

const VALUE = '{"claudeAiOauth":{"accessToken":"secret-access"}}';

type Call = { url: string; method?: string; auth?: string; body?: string };
function recorder(answer: (c: Call) => Response = () => new Response("{}", { status: 200 })) {
  const calls: Call[] = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    const c = { url, method: init?.method ?? "GET", auth: (init?.headers as Record<string, string>)?.authorization, body: init?.body as string | undefined };
    calls.push(c);
    return answer(c);
  }) as unknown as typeof fetch;
  return { calls, fetchFn };
}

describe("an agent's Claude login in Cloud, on the pool routes (pool credential, #698)", () => {
  it("GET and PUT /v1/runtime/agents/:id/logins, with one person's as ?person=, url-encoded", async () => {
    const r = recorder((c) => new Response(JSON.stringify(c.method === "PUT" ? { stored: true } : { value: VALUE }), { status: 200 }));
    const c = new CloudClient("https://cloud.example/", "pool-cred", r.fetchFn);
    expect(await c.getLogin("a1")).toBe(VALUE);
    await c.putLogin("a1", undefined, VALUE);
    await c.getLogin("a1", "29:abc def");
    expect(r.calls[0]).toMatchObject({ url: "https://cloud.example/v1/runtime/agents/a1/logins", method: "GET", auth: "Bearer pool-cred" });
    expect(r.calls[1]).toMatchObject({ url: "https://cloud.example/v1/runtime/agents/a1/logins", method: "PUT" });
    expect(JSON.parse(r.calls[1].body!)).toEqual({ value: VALUE });
    expect(r.calls[2].url).toBe("https://cloud.example/v1/runtime/agents/a1/logins?person=29%3Aabc%20def");
  });

  it("none stored is null ONLY on Cloud's 404 no_login; an ingress 404 (any other body) is an error, never 'none'", async () => {
    const nologin = recorder(() => new Response(JSON.stringify({ error: "no_login" }), { status: 404 }));
    expect(await new CloudClient("https://c", "p", nologin.fetchFn).getLogin("a1")).toBeNull();
    const ingress = recorder(() => new Response("404 page not found", { status: 404 }));
    const e = await new CloudClient("https://c", "p", ingress.fetchFn).getLogin("a1").catch((x) => x);
    expect(e).toBeInstanceOf(CloudError);
    expect(e.status).toBe(404);
    const other = recorder(() => new Response(JSON.stringify({ error: "not_found" }), { status: 404 }));
    await expect(new CloudClient("https://c", "p", other.fetchFn).getLogin("a1")).rejects.toBeInstanceOf(CloudError);
  });

  it("a refusal throws with the status only, never the value", async () => {
    const r = recorder(() => new Response(JSON.stringify({ error: "x" }), { status: 500 }));
    const e = await new CloudClient("https://c", "p", r.fetchFn).putLogin("a1", undefined, VALUE).catch((x) => x);
    expect(e).toBeInstanceOf(CloudError);
    expect(String(e.message)).not.toContain("secret-access");
  });

  it("auth-state and alerts: POST /v1/runtime/agents/:id/auth-state {authState, provider[, person]} and /alerts {cause, tool, detail}", async () => {
    const r = recorder();
    const c = new CloudClient("https://c", "p", r.fetchFn);
    await c.postAuthState("a1", "ok", "claude");
    await c.postAuthState("a1", "expired", "claude", "u1");
    await c.postAlert("a1", { cause: "permission", tool: "mcp__store__x", detail: "refused" });
    expect(r.calls.map((x) => `${x.method} ${x.url}`)).toEqual([
      "POST https://c/v1/runtime/agents/a1/auth-state",
      "POST https://c/v1/runtime/agents/a1/auth-state",
      "POST https://c/v1/runtime/agents/a1/alerts",
    ]);
    expect(JSON.parse(r.calls[0].body!)).toEqual({ authState: "ok", provider: "claude" });
    expect(JSON.parse(r.calls[1].body!)).toEqual({ authState: "expired", provider: "claude", person: "u1" });
    expect(JSON.parse(r.calls[2].body!)).toEqual({ cause: "permission", tool: "mcp__store__x", detail: "refused" });
  });
});

describe("every Cloud call runtime-api makes is on a path the way into Cloud serves", () => {
  it("each method of the client calls /v1/runtime, /v1/pool or /v1/turn only (the ingress answers anything else with its own 404)", async () => {
    const r = recorder((c) => new Response(JSON.stringify(c.method === "GET" ? { value: "v" } : { values: [] }), { status: 200 }));
    const c = new CloudClient("https://c", "p", r.fetchFn) as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
    const proto = Object.getOwnPropertyNames(CloudClient.prototype).filter((n) => n !== "constructor" && typeof c[n] === "function" && !n.startsWith("_"));
    for (const n of proto) {
      // Each public method, with plain arguments: what it calls is what is checked, not what it does with the answer.
      await c[n]("a1", "ok", "claude", { cause: "permission", tool: "t", detail: "d" }).catch(() => {});
    }
    expect(r.calls.length).toBeGreaterThan(0);
    const bad = r.calls.map((x) => new URL(x.url).pathname).filter((p) => !/^\/v1\/(runtime|pool|turn)\//.test(p));
    expect(bad).toEqual([]);
  });
});
