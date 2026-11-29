import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Envelope } from "../core/contracts";
import { admit, type AdmitAgent, type AdmitDeps } from "./admit";

const sent: string[] = [];
const ephemeral: string[] = [];
const calls: string[] = [];

function agent(over: Record<string, unknown> = {}, privateChannel = true): AdmitAgent {
  return {
    cfg: { name: "bot", displayName: "Bot", ...over } as AdmitAgent["cfg"],
    conn: {
      reply: () => ({ send: async (t: string) => void sent.push(t) }),
      ...(privateChannel ? { postEphemeral: async (_c: string, _u: string, t: string) => (ephemeral.push(t), true) } : {}),
    } as unknown as AdmitAgent["conn"],
  };
}
const env: Envelope = { channel: "slack", conversation: "C1", user: "U1", text: "hello", mediaPaths: [] };
const always = { shouldSay: () => true };

function deps(over: Partial<AdmitDeps<AdmitAgent>> = {}): AdmitDeps<AdmitAgent> {
  return {
    hasAccess: async () => (calls.push("access"), true),
    noticeFor: () => "you have no access",
    unknownNotice: always,
    policies: undefined,
    policyNotice: always,
    pastedLogins: new Map(),
    looksLikeCode: () => false,
    submitPastedCode: async () => (calls.push("paste"), true),
    parseCommand: () => undefined,
    runCommand: async () => null,
    hasOwnLogin: async () => true,
    askLogin: async () => (calls.push("ask"), true),
    providerLabelOf: () => "Claude",
    ...over,
  };
}

beforeEach(() => {
  sent.length = ephemeral.length = calls.length = 0;
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("admit", () => {
  it("admits a person with access, no policy, no command and a login", async () => {
    expect(await admit(deps(), "bot", agent(), env)).toEqual({ admitted: true });
    expect(sent).toEqual([]);
  });

  it("stops someone without access, tells them privately, and checks nothing after", async () => {
    const d = deps({ hasAccess: async () => false, parseCommand: vi.fn(), policies: { check: vi.fn() } });
    expect(await admit(d, "bot", agent(), env)).toEqual({ admitted: false, why: "no_access" });
    expect(ephemeral).toEqual(["you have no access"]);
    expect(d.parseCommand).not.toHaveBeenCalled();
    expect(d.policies!.check).not.toHaveBeenCalled();
  });

  it("tells someone without access in the conversation when the channel has no private message", async () => {
    await admit(deps({ hasAccess: async () => false }), "bot", agent({}, false), env);
    expect(sent).toEqual(["you have no access"]);
  });

  it("says the no-access notice only when the limiter allows it", async () => {
    await admit(deps({ hasAccess: async () => false, unknownNotice: { shouldSay: () => false } }), "bot", agent(), env);
    expect([...sent, ...ephemeral]).toEqual([]);
  });

  it("stops someone who has not acknowledged the policies, before any command", async () => {
    const d = deps({ policies: { check: async () => ({ ok: false, notice: "read the policies" }) }, parseCommand: vi.fn() });
    expect(await admit(d, "bot", agent(), env)).toEqual({ admitted: false, why: "policy" });
    expect(ephemeral).toEqual(["read the policies"]);
    expect(d.parseCommand).not.toHaveBeenCalled();
  });

  it("a code pasted where a login waits completes the login and is not a turn", async () => {
    const pastedLogins = new Map([["bot\u0000C1", { owner: "U1", until: Date.now() + 60_000 }]]);
    const d = deps({ pastedLogins, looksLikeCode: () => true, parseCommand: vi.fn() });
    expect(await admit(d, "bot", agent(), env)).toEqual({ admitted: false, why: "pasted_code" });
    expect(calls).toContain("paste");
    expect(pastedLogins.size).toBe(0);
    expect(d.parseCommand).not.toHaveBeenCalled();
  });

  it("an expired wait for a pasted code is an ordinary message", async () => {
    const pastedLogins = new Map([["bot\u0000C1", { owner: "U1", until: Date.now() - 1 }]]);
    expect(await admit(deps({ pastedLogins, looksLikeCode: () => true }), "bot", agent(), env)).toEqual({ admitted: true });
  });

  it("answers a command in the conversation and stops", async () => {
    const d = deps({ parseCommand: () => ({ name: "help" }), runCommand: async () => "the help text" });
    expect(await admit(d, "bot", agent(), env)).toEqual({ admitted: false, why: "command" });
    expect(sent).toEqual(["the help text"]);
  });

  it("a command that already spoke posts nothing more", async () => {
    const d = deps({ parseCommand: () => ({ name: "connect" }), runCommand: async () => "" });
    expect(await admit(d, "bot", agent(), env)).toEqual({ admitted: false, why: "command" });
    expect(sent).toEqual([]);
  });

  it("a command that fails says so, and stops", async () => {
    const d = deps({ parseCommand: () => ({ name: "status" }), runCommand: async () => { throw new Error("boom"); } });
    await admit(d, "bot", agent(), env);
    expect(sent[0]).toMatch(/couldn't run that — boom/);
  });

  it("a word that is not one of our commands goes on to a turn", async () => {
    const d = deps({ parseCommand: () => ({ name: "wow" }), runCommand: async () => null });
    expect(await admit(d, "bot", agent(), env)).toEqual({ admitted: true });
  });

  it("a command is answered before the login gate, so help works on an agent with no login", async () => {
    const d = deps({ parseCommand: () => ({ name: "help" }), runCommand: async () => "help" });
    expect(await admit(d, "bot", agent({ auth_state: "unconfigured" }), env)).toEqual({ admitted: false, why: "command" });
    expect(calls).not.toContain("ask");
  });

  it("a shared agent with no login asks in the channel and stops", async () => {
    const askLogin = vi.fn(async () => true);
    expect(await admit(deps({ askLogin }), "bot", agent({ auth_state: "expired" }), env)).toEqual({ admitted: false, why: "login" });
    expect(askLogin).toHaveBeenCalledWith("bot", "Bot", "C1", undefined, "U1");
  });

  it("a per-person agent asks the speaker for their own login", async () => {
    const askLogin = vi.fn(async () => true);
    const d = deps({ askLogin, hasOwnLogin: async () => false });
    expect(await admit(d, "bot", agent({ inference_mode: "per_user" }), env)).toEqual({ admitted: false, why: "login" });
    expect(askLogin).toHaveBeenCalledWith("bot", "Bot", "C1", "U1", "U1");
  });

  it("a per-person agent whose speaker has a login is admitted, whatever auth_state says", async () => {
    expect(await admit(deps(), "bot", agent({ inference_mode: "per_user", auth_state: "error" }), env)).toEqual({ admitted: true });
  });

  it("an auth prompt that fails still stops the message", async () => {
    const d = deps({ askLogin: async () => { throw new Error("slack down"); } });
    expect(await admit(d, "bot", agent({ auth_state: "error" }), env)).toEqual({ admitted: false, why: "login" });
  });

  it("runs the gates in the order access, policy, pasted code, command, login", async () => {
    const order: string[] = [];
    const d = deps({
      hasAccess: async () => (order.push("access"), true),
      policies: { check: async () => (order.push("policy"), { ok: true as const }) },
      pastedLogins: new Map([["bot\u0000C1", { owner: undefined, until: Date.now() + 1000 }]]),
      looksLikeCode: () => (order.push("paste"), false),
      parseCommand: () => (order.push("command"), undefined),
      askLogin: async () => (order.push("login"), true),
    });
    await admit(d, "bot", agent({ auth_state: "expired" }), env);
    expect(order).toEqual(["access", "policy", "paste", "command", "login"]);
  });
});
