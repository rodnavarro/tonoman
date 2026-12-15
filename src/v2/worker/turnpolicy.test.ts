import { describe, it, expect, vi } from "vitest";
import { turnPolicyGate } from "./turnpolicy";
import { POLICY_GATE_UNREACHABLE } from "../../worker/policygate";

const cloud = { apiUrl: "http://cloud.test/", token: "tt1.x.y" };
const reply = (status: number, body: unknown) => vi.fn(async () => new Response(JSON.stringify(body), { status }));

describe("the policy gate of a turn", () => {
  it("asks Cloud's turn route with the turn token", async () => {
    const f = reply(200, { ok: true });
    await turnPolicyGate({ fetchImpl: f as never })(cloud, "a1", "U1");
    expect(f).toHaveBeenCalledWith("http://cloud.test/v1/turn/policy-gate", expect.objectContaining({ method: "POST", headers: { authorization: "Bearer tt1.x.y" } }));
  });

  it("lets a person through who is cleared, and remembers it for a minute", async () => {
    let t = 0;
    const f = reply(200, { ok: true });
    const gate = turnPolicyGate({ fetchImpl: f as never, now: () => t });
    expect(await gate(cloud, "a1", "U1")).toEqual({ ok: true });
    t = 59_000;
    await gate({ ...cloud, token: "tt1.other.token" }, "a1", "U1"); // a new turn has a new token, and still hits the cache
    expect(f).toHaveBeenCalledTimes(1);
    t = 61_000;
    await gate(cloud, "a1", "U1");
    expect(f).toHaveBeenCalledTimes(2);
  });

  it("stops a person who has not acknowledged, with Cloud's notice, and does not remember a no", async () => {
    const f = reply(200, { ok: false, notice: "Before I can help, please read and acknowledge Acme's AI Policy: https://hub/x", pending: ["ai"] });
    const gate = turnPolicyGate({ fetchImpl: f as never });
    expect(await gate(cloud, "a1", "U1")).toEqual({ ok: false, notice: "Before I can help, please read and acknowledge Acme's AI Policy: https://hub/x" });
    await gate(cloud, "a1", "U1");
    expect(f).toHaveBeenCalledTimes(2);
  });

  it("lets nobody through when Cloud cannot answer (an error, a refusal, a bad answer, no connection)", async () => {
    for (const f of [reply(500, {}), reply(401, {}), reply(404, {}), reply(200, { nope: 1 }), vi.fn(async () => { throw new Error("down"); })]) {
      expect(await turnPolicyGate({ fetchImpl: f as never })(cloud, "a1", "U1")).toEqual({ ok: false, notice: POLICY_GATE_UNREACHABLE });
    }
  });

  it("keeps one person's yes apart from another's, and one agent's from another's", async () => {
    const f = reply(200, { ok: true });
    const gate = turnPolicyGate({ fetchImpl: f as never });
    await gate(cloud, "a1", "U1");
    await gate(cloud, "a1", "U2");
    await gate(cloud, "a2", "U1");
    expect(f).toHaveBeenCalledTimes(3);
  });
});
