import { describe, expect, it } from "vitest";
import { CloudClient, CloudError } from "./client";
import { loginRef } from "./logins";

const VALUE = '{"claudeAiOauth":{"accessToken":"secret-access"}}';

describe("an agent's Claude login in Cloud (pool credential)", () => {
  it("the ref is the agent's, or one person's of it", () => {
    expect(loginRef("a1")).toBe("claude.login:a1");
    expect(loginRef("a1", "u1")).toBe("claude.login:a1:u1");
  });

  it("GET and PUT the agent's secret by its ref, url-encoded, with the pool credential", async () => {
    const calls: { url: string; method?: string; auth?: string; body?: string }[] = [];
    const fetchFn = (async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method, auth: (init?.headers as Record<string, string>).authorization, body: init?.body as string | undefined });
      return new Response(JSON.stringify(init?.method === "PUT" ? { ref: "x", stored: true } : { ref: "x", value: VALUE }), { status: 200 });
    }) as unknown as typeof fetch;
    const c = new CloudClient("https://cloud.example/", "pool-cred", fetchFn);
    expect(await c.agentSecret("a1", loginRef("a1"))).toBe(VALUE);
    await c.putAgentSecret("a1", loginRef("a1"), VALUE);
    expect(calls[0]).toMatchObject({ url: "https://cloud.example/v1/system/agents/a1/secrets/claude.login%3Aa1", method: "GET", auth: "Bearer pool-cred" });
    expect(calls[1]).toMatchObject({ url: "https://cloud.example/v1/system/agents/a1/secrets/claude.login%3Aa1", method: "PUT" });
    expect(JSON.parse(calls[1].body!)).toEqual({ value: VALUE });
  });

  it("none stored (404) is null; any other refusal throws with the status only, never the value", async () => {
    const answer = (status: number) => (async () => new Response(JSON.stringify({ error: "x" }), { status })) as unknown as typeof fetch;
    expect(await new CloudClient("https://c", "p", answer(404)).agentSecret("a1", "claude.login:a1")).toBeNull();
    const e = await new CloudClient("https://c", "p", answer(500)).putAgentSecret("a1", "claude.login:a1", VALUE).catch((x) => x);
    expect(e).toBeInstanceOf(CloudError);
    expect(String(e.message)).not.toContain("secret-access");
  });
});
