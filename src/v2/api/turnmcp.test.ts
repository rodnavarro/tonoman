import { describe, expect, it } from "vitest";
import { checkTurnMcpConfig, resolveTurnMcpServers, turnMcpOnlyAgents, withTurnMcp } from "./turnmcp";

const SECRET = "s3cret-header-value-123";
const entry = { agent: "agent-a", name: "tools", url: "http://tools.internal.test:3000/mcp", headersEnv: { Authorization: "TOOLS_AUTH" } };

describe("turnMcpServers: the config", () => {
  it("is empty when the file has none", () => {
    expect(checkTurnMcpConfig(undefined)).toEqual([]);
  });

  it("reads an entry and refuses unknown keys, a missing agent and a bad variable name", () => {
    expect(checkTurnMcpConfig([entry])).toEqual([entry]);
    expect(() => checkTurnMcpConfig([{ ...entry, headers: { Authorization: "x" } }])).toThrow(/"headers" is not known/);
    expect(() => checkTurnMcpConfig([{ ...entry, agent: "" }])).toThrow(/needs an agent id/);
    expect(() => checkTurnMcpConfig([{ ...entry, headersEnv: { Authorization: "not a name" } }])).toThrow(/not a variable name/);
    expect(() => checkTurnMcpConfig({})).toThrow(/must be a list/);
  });
});

describe("turnMcpServers: resolved at start", () => {
  it("takes each header value from its variable, by agent", () => {
    const m = resolveTurnMcpServers([entry], { TOOLS_AUTH: `Bearer ${SECRET}` }, ["tools.internal.test"]);
    expect(m.get("agent-a")).toEqual([{ name: "tools", url: entry.url, headers: { Authorization: `Bearer ${SECRET}` } }]);
    expect(m.has("agent-b")).toBe(false);
  });

  it("stops the start when a variable is missing, naming the variable and never a value", () => {
    expect(() => resolveTurnMcpServers([entry], {}, ["tools.internal.test"])).toThrow(/the variable TOOLS_AUTH for the header "Authorization" is not set/);
  });

  it("applies the jobs' rule: plain http only for a host the operator allowed (TONOMAN_JOB_MCP_ALLOWED_HOSTS)", () => {
    let err = "";
    try {
      resolveTurnMcpServers([entry], { TOOLS_AUTH: `Bearer ${SECRET}` }, []);
    } catch (e) {
      err = (e as Error).message;
    }
    expect(err).toMatch(/turnMcpServers of agent "agent-a": .*must be https/);
    expect(err).not.toContain(SECRET);
    expect(resolveTurnMcpServers([{ ...entry, url: "https://tools.example.test/mcp" }], { TOOLS_AUTH: "x" }, []).get("agent-a")).toHaveLength(1);
  });

  it("refuses a cloud metadata address even when listed", () => {
    expect(() => resolveTurnMcpServers([{ ...entry, url: "http://169.254.169.254/mcp" }], { TOOLS_AUTH: "x" }, [])).toThrow(/metadata|https/);
  });
});

describe("turnMcpServers: the claim", () => {
  const servers = resolveTurnMcpServers([entry], { TOOLS_AUTH: `Bearer ${SECRET}` }, ["tools.internal.test"]);

  it("adds the servers, with their headers and the operator's host list, to a TURN of that agent only", () => {
    const p = withTurnMcp("turn", { agent: "agent-a", text: "hi" }, servers, ["tools.internal.test"]) as Record<string, unknown>;
    expect(p.mcpServers).toEqual([{ name: "tools", url: entry.url, headers: { Authorization: `Bearer ${SECRET}` } }]);
    expect(p.mcpAllowedHosts).toEqual(["tools.internal.test"]);
    expect(p.text).toBe("hi");
  });

  it("leaves another agent's turn, a job and a skill run unchanged (the same object)", () => {
    const other = { agent: "agent-b", text: "hi" };
    expect(withTurnMcp("turn", other, servers, [])).toBe(other);
    const job = { agent: "agent-a", prompt: "x" };
    expect(withTurnMcp("job", job, servers, [])).toBe(job);
    const run = { agentId: "agent-a" };
    expect(withTurnMcp("skill_run", run, servers, [])).toBe(run);
    expect(withTurnMcp("turn", other, undefined, [])).toBe(other);
  });

  it("never changes the stored payload: the claim gets a copy", () => {
    const stored = { agent: "agent-a", text: "hi" };
    const p = withTurnMcp("turn", stored, servers, []) as Record<string, unknown>;
    expect(stored).toEqual({ agent: "agent-a", text: "hi" });
    (p.mcpServers as { headers: Record<string, string> }[])[0].headers.Authorization = "changed";
    expect(servers.get("agent-a")![0].headers.Authorization).toBe(`Bearer ${SECRET}`);
  });
});

describe("turnMcpServers: only (a grant list)", () => {
  it("reads only: true, refuses a value that is not true or false, and refuses entries of one agent that disagree", () => {
    expect(checkTurnMcpConfig([{ ...entry, only: true }])).toEqual([{ ...entry, only: true }]);
    expect(checkTurnMcpConfig([{ ...entry, only: false }])).toEqual([entry]);
    expect(() => checkTurnMcpConfig([{ ...entry, only: "yes" }])).toThrow(/only must be true or false/);
    expect(() => checkTurnMcpConfig([{ ...entry, only: true }, { ...entry, name: "more" }])).toThrow(/every entry must say the same "only"/);
    expect(checkTurnMcpConfig([{ ...entry, only: true }, { ...entry, name: "more", only: true }, { ...entry, agent: "agent-b" }])).toHaveLength(3);
  });

  it("names the agents that are only their servers", () => {
    expect([...turnMcpOnlyAgents(checkTurnMcpConfig([{ ...entry, only: true }, { ...entry, agent: "agent-b" }]))]).toEqual(["agent-a"]);
    expect(turnMcpOnlyAgents([]).size).toBe(0);
  });

  it("the claim of that agent's turn says mcpOnly; another agent's turn, and an agent that is not only, do not", () => {
    const servers = resolveTurnMcpServers([entry, { ...entry, agent: "agent-b" }], { TOOLS_AUTH: `Bearer ${SECRET}` }, ["tools.internal.test"]);
    const only = new Set(["agent-a"]);
    expect((withTurnMcp("turn", { agent: "agent-a" }, servers, [], only) as Record<string, unknown>).mcpOnly).toBe(true);
    expect((withTurnMcp("turn", { agent: "agent-b" }, servers, [], only) as Record<string, unknown>).mcpOnly).toBeUndefined();
    expect((withTurnMcp("turn", { agent: "agent-a" }, servers, []) as Record<string, unknown>).mcpOnly).toBeUndefined();
    const job = { agent: "agent-a", prompt: "x" };
    expect(withTurnMcp("job", job, servers, [], only)).toBe(job);
  });
});
