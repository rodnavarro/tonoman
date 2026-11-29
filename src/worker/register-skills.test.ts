// The platform registers the Skill catalogue, once, with the system token (SKILL-CATALOGUE-FROM-CODE).
// A runtime on a pool credential registers nothing (POOL-SEES-ONLY-ITS-OWN). `tonoman skills register`
// is the one-shot that does it for a v2 stack and for a deploy.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerBuiltinSkills } from "./worker";
import { resolveCommand } from "../cli";

const env = { ...process.env };
let calls: { url: string; method?: string; auth?: string; body: { version: number; hooks: unknown[] } }[] = [];

beforeEach(() => {
  calls = [];
  process.env.TONOMANCLOUD_API_URL = "https://api.test";
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    calls.push({ url, method: init.method, auth: (init.headers as Record<string, string>).authorization, body: JSON.parse(String(init.body)) });
    return new Response("{}", { status: 200 });
  });
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  process.env = { ...env };
});

describe("registering the built-in Skills", () => {
  it("a pool credential registers nothing", async () => {
    process.env.TONOMANCLOUD_API_TOKEN = "tpc_pool-credential";
    const r = await registerBuiltinSkills();
    expect(calls).toHaveLength(0);
    expect(r).toMatchObject({ registered: 0, skipped: true });
  });

  it("a system token PUTs each built-in Skill with its manifest", async () => {
    process.env.TONOMANCLOUD_API_TOKEN = "sys-token";
    const r = await registerBuiltinSkills();
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => c.method === "PUT" && c.auth === "Bearer sys-token" && c.url.startsWith("https://api.test/v1/system/skills/"))).toBe(true);
    expect(calls.every((c) => typeof c.body.version === "number" && Array.isArray(c.body.hooks))).toBe(true);
    expect(r).toMatchObject({ registered: calls.length, failed: 0, skipped: false });
  });

  it("a refused PUT counts as failed", async () => {
    process.env.TONOMANCLOUD_API_TOKEN = "sys-token";
    vi.stubGlobal("fetch", async () => new Response("no", { status: 401 }));
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await registerBuiltinSkills()).toMatchObject({ registered: 0, skipped: false });
  });

  it("no API address: nothing to register into", async () => {
    delete process.env.TONOMANCLOUD_API_URL;
    expect(await registerBuiltinSkills()).toMatchObject({ registered: 0, skipped: true });
    expect(calls).toHaveLength(0);
  });

  it("`tonoman skills register` resolves to its own command", () => {
    expect(resolveCommand(["skills", "register"])).toEqual({ kind: "skills-register" });
    expect(resolveCommand(["skills"])).toMatchObject({ kind: "usage", exitCode: 2 });
  });
});
