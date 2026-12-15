// A sign-in from the Hub's page (second-brain#626): the gate's own calls with no channel, run by the worker for the work kinds `auth_start` and `auth_code`.
import { describe, expect, it, vi } from "vitest";
import { finishSignIn, startSignIn, type AuthGateDeps } from "../../worker/authgate";
import { makeHandler } from "./main";
import type { TurnRuntime } from "./turns";
import type { WorkItem } from "./client";

const deps = (ops: unknown, extra: Partial<AuthGateDeps> = {}) => {
  const calls = { state: [] as unknown[][], login: [] as unknown[][] };
  const d = {
    ops: () => ops,
    conn: () => undefined,
    setAuthState: async (...a: unknown[]) => void calls.state.push(a),
    onLogin: async (...a: unknown[]) => void calls.login.push(a),
    ...extra,
  } as unknown as AuthGateDeps;
  return { d, calls };
};

describe("startSignIn", () => {
  it("gives the address of the provider's sign-in", async () => {
    const { d } = deps({ startHeadless: async () => ({ url: "https://claude.ai/oauth/authorize?x=1" }) });
    expect(await startSignIn(d, "g-a")).toEqual({ ok: true, url: "https://claude.ai/oauth/authorize?x=1" });
  });
  it("says in words when the agent cannot, or when starting fails, and never throws", async () => {
    expect(await startSignIn(deps(undefined).d, "g-a")).toMatchObject({ ok: false, reason: expect.stringMatching(/cannot sign in/) });
    const r = await startSignIn(deps({ startHeadless: async () => { throw new Error("fetch failed ECONNREFUSED"); } }).d, "g-a");
    expect(r).toMatchObject({ ok: false, reason: expect.stringContaining("ECONNREFUSED") });
  });
  it("does not offer a device-code login (codex): its code is for the person to enter at the provider", async () => {
    expect(await startSignIn(deps({ startHeadless: async () => ({ url: "https://x", code: "ABCD-EFGH" }) }).d, "g-a")).toMatchObject({ ok: false, reason: expect.stringMatching(/device code/) });
  });
});

describe("finishSignIn", () => {
  it("a good code signs the agent in: the registry is told ok, for the person when the login was theirs, and the person is registered", async () => {
    const { d, calls } = deps({ submitCode: async () => ({ ok: true, status: "logged in", loginTail: "" }) });
    expect(await finishSignIn(d, "g-a", "U1", "U1", " code-123 ")).toEqual({ ok: true });
    expect(calls.state[0]).toEqual(["g-a", "ok", "U1", "claude"]);
    expect(calls.login).toHaveLength(1);
  });
  it("a code that did not complete the login says why in the harness's words, with the code taken out, and the state is error", async () => {
    const { d, calls } = deps({ submitCode: async () => ({ ok: false, status: "invalid code code-123 expired", loginTail: "" }) });
    const r = await finishSignIn(d, "g-a", undefined, "hub", "code-123");
    expect(r).toMatchObject({ ok: false });
    expect(JSON.stringify(r)).not.toContain("code-123");
    expect((r as { reason: string }).reason).toContain("[code]");
    expect(calls.state[0]).toEqual(["g-a", "error", undefined, "claude"]);
    expect(calls.login).toHaveLength(0);
  });
  it("a harness that throws is a reason, not a crash, and the code is not in it", async () => {
    const r = await finishSignIn(deps({ submitCode: async () => { throw new Error("spawn failed for code-123"); } }).d, "g-a", undefined, "hub", "code-123");
    expect(r).toMatchObject({ ok: false });
    expect(JSON.stringify(r)).not.toContain("code-123");
  });
});

describe("the worker's handler for auth_start and auth_code", () => {
  const item = (kind: string, payload: Record<string, unknown>) => ({ id: "w1", kind, attempt: 1, lease_until: "", payload }) as unknown as WorkItem;
  const ctx = () => ({ signal: new AbortController().signal, postEvents: async () => {} });
  const handler = (rt: Partial<TurnRuntime>) => makeHandler({ inference: "subscription", apiUrl: "http://api" } as never, rt as TurnRuntime);

  it("auth_start answers with the address; auth_code with the outcome; a person's own login passes the person", async () => {
    const start = vi.fn(async () => ({ ok: true as const, url: "https://claude.ai/x" }));
    const finish = vi.fn(async () => ({ ok: true as const }));
    const h = handler({ signInStart: start, signInFinish: finish });
    expect(await h(item("auth_start", { agent: "g-a" }), ctx())).toEqual({ state: "done", result: { ok: true, url: "https://claude.ai/x" } });
    expect(start).toHaveBeenCalledWith("g-a", undefined);
    expect(await h(item("auth_code", { agent: "g-a", user: "U1", speaker: "acc-1", code: "c-1" }), ctx())).toEqual({ state: "done", result: { ok: true } });
    expect(finish).toHaveBeenCalledWith("g-a", "U1", "acc-1", "c-1");
  });
  it("a refusal is a result with its reason in words, not a failed item; no code and no agent are told plainly", async () => {
    const h = handler({ signInStart: async () => ({ ok: false as const, reason: "this agent cannot sign in from here" }) });
    expect(await h(item("auth_start", { agent: "g-a" }), ctx())).toMatchObject({ state: "done", result: { ok: false, reason: expect.stringMatching(/cannot sign in/) } });
    expect(await h(item("auth_code", { agent: "g-a" }), ctx())).toMatchObject({ state: "done", result: { ok: false, reason: "no code was given" } });
    expect(await h(item("auth_start", {}), ctx())).toMatchObject({ state: "failed" });
  });
  it("a runtime with no sign-in operations says so", async () => {
    expect(await handler({})(item("auth_start", { agent: "g-a" }), ctx())).toMatchObject({ state: "done", result: { ok: false } });
  });
});
