// second-brain#628: on v2 the runtime knows whether a seat agent's shared Claude login is signed in (the login is on the worker's
// volume); Cloud's auth_state is only a report. A sign-in completed in the chat never reached Cloud, so the agent stayed gated.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { signedInAgents, statusSaysSignedIn } from "./loginstatus";
import { configFromRoster, sharedSeatRow } from "./runtime";
import { reflectAuthState } from "../../worker/worker";
import { admit, type AdmitAgent, type AdmitDeps } from "../../worker/admit";

beforeEach(() => void vi.spyOn(console, "log").mockImplementation(() => {}));

const ID = "00000000-0000-4000-8000-0000000000aa";
const row = (over: Record<string, unknown> = {}) => ({
  id: ID,
  source: "cloud",
  config: { guid: ID, name: "nova", channel: "teams", tenant: "acme", inferenceMode: "shared", authState: "unconfigured", ...over },
});
const first = (r: ReturnType<typeof row>, signedIn?: Set<string>) =>
  (configFromRoster([r] as never, { log: () => {}, signedIn }) as unknown as { agents: Record<string, unknown>[] }).agents[0]!;

describe("whether Claude Code says a login is signed in", () => {
  const now = Date.parse("2026-12-16T00:00:00Z");
  it("logged in with an expiry ahead (or none) is signed in; logged out, expired, or no answer is not", () => {
    expect(statusSaysSignedIn('{"loggedIn":true,"authMethod":"claude.ai","loginExpiresAt":"2027-01-14T09:35:47Z"}', now)).toBe(true);
    expect(statusSaysSignedIn('{"loggedIn":true}', now)).toBe(true);
    expect(statusSaysSignedIn('{"loggedIn":false}', now)).toBe(false);
    expect(statusSaysSignedIn('{"loggedIn":true,"loginExpiresAt":"2026-12-15T23:59:59Z"}', now)).toBe(false);
    expect(statusSaysSignedIn("", now)).toBe(false);
    expect(statusSaysSignedIn("not json", now)).toBe(false);
  });

  it("asks once per agent, in that agent's own config folder; a failing check counts as not signed in", async () => {
    const dirs: string[] = [];
    const status = vi.fn(async (dir: string) => {
      dirs.push(dir);
      if (dir.endsWith("/b")) throw new Error("spawn failed");
      return dir.endsWith("/a") ? '{"loggedIn":true}' : '{"loggedIn":false}';
    });
    const ok = await signedInAgents(["a", "b", "c"], (id) => `/logins/agents/${id}`, status);
    expect([...ok]).toEqual(["a"]);
    expect(dirs.sort()).toEqual(["/logins/agents/a", "/logins/agents/b", "/logins/agents/c"]);
  });
});

describe("the gate reads the runtime's own login, not Cloud's auth_state", () => {
  it("only a shared seat agent on the Claude harness is checked", () => {
    expect(sharedSeatRow(row() as never)).toBe(true);
    expect(sharedSeatRow(row({ inferenceRoute: "seat" }) as never)).toBe(true);
    expect(sharedSeatRow(row({ inferenceMode: "per_user" }) as never)).toBe(false);
    expect(sharedSeatRow(row({ inferenceRoute: "bedrock" }) as never)).toBe(false);
    expect(sharedSeatRow(row({ inferenceProvider: "codex" }) as never)).toBe(false);
  });

  it("signed in on the worker while Cloud says 'unconfigured': ok, so the gate does not ask", async () => {
    const cfg = first(row(), new Set([ID]));
    expect(cfg).toMatchObject({ auth_state: "ok", inference_mode: "shared" });
    expect(await admit(deps(), ID, agent(cfg), env)).toEqual({ admitted: true });
  });

  it("not signed in (or expired) on the worker: Cloud's state stays, so the gate asks", async () => {
    const cfg = first(row(), new Set());
    expect(cfg).toMatchObject({ auth_state: "unconfigured" });
    const askLogin = vi.fn(async () => true);
    expect(await admit(deps({ askLogin }), ID, agent(cfg), env)).toEqual({ admitted: false, why: "login" });
    expect(askLogin).toHaveBeenCalled();
  });

  it("a per-person agent is not made ok by the agent's own login", () => {
    expect(first(row({ inferenceMode: "per_user" }), new Set([ID]))).toMatchObject({ inference_mode: "per_user", auth_state: "unconfigured" });
  });

  it("after a sign-in in the chat ('ok'), the very next message is not gated, with no Cloud to tell", async () => {
    const cfg = first(row(), new Set());
    reflectAuthState(cfg as never, "ok");
    expect(await admit(deps(), ID, agent(cfg), env)).toEqual({ admitted: true });
    reflectAuthState(cfg as never, "unconfigured");
    expect(cfg.auth_state).toBe("error");
  });
});

const env = { channel: "teams", conversation: "a:1chat", user: "aad-1", text: "hello", mediaPaths: [] } as never;
function agent(cfg: Record<string, unknown>): AdmitAgent {
  return { cfg: { displayName: "Nova", ...cfg }, conn: { reply: () => ({ send: async () => {} }) } } as unknown as AdmitAgent;
}
function deps(over: Partial<AdmitDeps<AdmitAgent>> = {}): AdmitDeps<AdmitAgent> {
  const always = { shouldSay: () => false };
  return {
    hasAccess: async () => true,
    noticeFor: () => "",
    unknownNotice: always,
    policies: undefined,
    policyNotice: always,
    pastedLogins: new Map(),
    looksLikeCode: () => false,
    submitPastedCode: async () => true,
    parseCommand: () => undefined,
    runCommand: async () => null,
    hasOwnLogin: async () => true,
    askLogin: async () => true,
    providerLabelOf: () => "Claude",
    ...over,
  } as AdmitDeps<AdmitAgent>;
}
