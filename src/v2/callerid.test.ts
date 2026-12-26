// The caller identity of a turn, for the turn MCP servers that ask for it (Cloud #574). Real files, a real stub MCP server that records the headers it receives.
import { promises as fs } from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { callerHeaders, isCallerHeader, withoutCallerHeaders } from "./callerid";
import { checkTurnMcpConfig, resolveTurnMcpServers, turnMcpCallerIdentity, withTurnMcp } from "./api/turnmcp";
import { currentTurnMcp, withTurnMcpServers } from "./worker/turnmcp";

const OID_A = "11111111-2222-4333-8444-555555555555";
const OID_B = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const TID = "99999999-8888-4777-8666-555555555555";
const BEARER = "service-bearer-value";
const ref = { tenantId: TID, fromAad: OID_A };
const entry = { agent: "agent-a", name: "tools", url: "http://127.0.0.1:1/mcp", headersEnv: { Authorization: "TOOLS_AUTH" } };

describe("the headers of one turn (callerid.ts)", () => {
  it("a Teams turn with an Entra id gets the oid, the tid and the channel, and no email", () => {
    expect(callerHeaders({ channel: "teams", user: OID_A, tenant: TID })).toEqual({
      "X-Tonoman-Caller-Channel": "teams",
      "X-Tonoman-Caller-Oid": OID_A,
      "X-Tonoman-Caller-Tid": TID,
    });
  });

  it("fails closed: no oid for user `-`, an empty user, the Teams fallback id, a job, a Hub chat or a Slack user, even one that looks like a GUID", () => {
    for (const user of ["-", "", "29:1AbC-def", null, undefined, "not-a-guid", OID_A + "x"]) expect(callerHeaders({ channel: "teams", user, tenant: TID })["X-Tonoman-Caller-Oid"]).toBeUndefined();
    for (const channel of ["job", "hub", "slack"]) {
      const h = callerHeaders({ channel, user: OID_A, tenant: TID });
      expect(h["X-Tonoman-Caller-Oid"]).toBeUndefined();
      expect(h["X-Tonoman-Caller-Tid"]).toBeUndefined();
      expect(h["X-Tonoman-Caller-Channel"]).toBe(channel);
    }
  });

  it("the oid and the tid go together or not at all (Cloud #577): no valid tenant means no oid and no tid", () => {
    for (const tenant of [undefined, null, "", "x", `${TID}x`, 42]) {
      expect(callerHeaders({ channel: "teams", user: OID_A, tenant })).toEqual({ "X-Tonoman-Caller-Channel": "teams" });
    }
  });

  it("a value that fails its check is left out: an unknown channel has no channel header", () => {
    expect(callerHeaders({ channel: "carrier-pigeon", user: OID_A, tenant: TID })).toEqual({});
    expect(callerHeaders({ channel: "teams", user: `${OID_A}\r\nX-Evil: 1`, tenant: TID })["X-Tonoman-Caller-Oid"]).toBeUndefined();
  });

  it("knows its family in any case, and drops it from a header set", () => {
    expect(isCallerHeader("x-TONOMAN-caller-oid")).toBe(true);
    expect(isCallerHeader("Authorization")).toBe(false);
    expect(withoutCallerHeaders({ Authorization: "a", "x-tonoman-caller-oid": "b", "X-Tonoman-Caller-Tid": "c" })).toEqual({ Authorization: "a" });
  });
});

describe("the operator's config and the claim (api/turnmcp.ts)", () => {
  it("reads callerIdentity: true, refuses another value", () => {
    expect(checkTurnMcpConfig([{ ...entry, callerIdentity: true }])[0]).toMatchObject({ callerIdentity: true });
    expect(checkTurnMcpConfig([entry])[0]).not.toHaveProperty("callerIdentity");
    expect(() => checkTurnMcpConfig([{ ...entry, callerIdentity: "yes" }])).toThrow(/callerIdentity must be true or false/);
  });

  it("refuses a headersEnv entry named X-Tonoman-Caller-* (any case) at start, naming the entry and the server", () => {
    for (const h of ["X-Tonoman-Caller-Oid", "x-tonoman-caller-tid", "X-TONOMAN-CALLER-FOO"]) {
      expect(() => checkTurnMcpConfig([{ ...entry, headersEnv: { [h]: "SOME_VAR" } }])).toThrow(/turnMcpServers\[0\] \(tools\).*set by the runtime/);
    }
  });

  it("puts the NAMES of the opted-in servers in the claim of that agent's turn, and no value; an entry that did not opt in is not named", () => {
    const list = checkTurnMcpConfig([{ ...entry, callerIdentity: true }, { ...entry, name: "plain" }]);
    const servers = resolveTurnMcpServers(list, { TOOLS_AUTH: `Bearer ${BEARER}` }, []);
    const claim = withTurnMcp("turn", { agent: "agent-a", user: OID_A, channel: "teams" }, servers, [], undefined, turnMcpCallerIdentity(list)) as Record<string, unknown>;
    expect(claim.mcpCallerIdentity).toEqual(["tools"]);
    expect(JSON.stringify(claim.mcpServers)).not.toMatch(/caller/i);
    const none = withTurnMcp("turn", { agent: "agent-a" }, servers, [], undefined, undefined) as Record<string, unknown>;
    expect(none).not.toHaveProperty("mcpCallerIdentity");
  });
});

/** A stub MCP server that answers as the real one does (Cloud #574): it reads the caller headers only next to the service bearer, keys the person by the oid
 *  (case-insensitive), and fails closed with 403 and {error: no_caller | tenant_not_allowed | not_listed}. It records the headers of each request. */
function stub() {
  const seen: Record<string, string | string[] | undefined>[] = [];
  const known = new Set([OID_A, OID_B]);
  const srv = http.createServer((req, res) => {
    seen.push({ ...req.headers });
    const say = (code: number, body: unknown) => (res.writeHead(code, { "content-type": "application/json" }), res.end(JSON.stringify(body)));
    if (req.headers.authorization !== `Bearer ${BEARER}`) return say(401, { error: "no_bearer" });
    const oid = String(req.headers["x-tonoman-caller-oid"] ?? "").toLowerCase();
    if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(oid)) return say(403, { error: "no_caller" });
    if (String(req.headers["x-tonoman-caller-tid"] ?? "").toLowerCase() !== TID) return say(403, { error: "tenant_not_allowed" });
    if (!known.has(oid)) return say(403, { error: "not_listed" });
    say(200, { tools: ["lookup"] });
  });
  return { seen, srv, listen: () => new Promise<number>((ok) => srv.listen(0, "127.0.0.1", () => ok((srv.address() as { port: number }).port))) };
}

let root: string;
let s: ReturnType<typeof stub>;
let port: number;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "callerid-"));
  s = stub();
  port = await s.listen();
});
afterEach(async () => {
  s.srv.close();
  await fs.rm(root, { recursive: true, force: true });
});

/** One turn, as the worker runs it: the claim's servers, then the call that the harness makes with the written config. */
async function turn(p: { user: string | null; channel: string; channelRef?: unknown; opted?: string[]; extraHeaders?: Record<string, string> }, log: string[] = []): Promise<{ status: number; body: unknown }> {
  const claim = {
    mcpServers: [
      { name: "tools", url: `http://127.0.0.1:${port}/mcp`, headers: { Authorization: `Bearer ${BEARER}`, ...(p.extraHeaders ?? {}) } },
      { name: "plain", url: `http://127.0.0.1:${port}/other`, headers: { Authorization: `Bearer ${BEARER}`, ...(p.extraHeaders ?? {}) } },
    ],
    mcpCallerIdentity: p.opted ?? ["tools"],
    user: p.user,
    messageChannel: p.channel,
    channelRef: p.channelRef,
  };
  let answer = { status: 0, body: undefined as unknown };
  await withTurnMcpServers(
    claim,
    async () => {
      const cfg = JSON.parse(await fs.readFile(currentTurnMcp()!.file, "utf8")) as { mcpServers: Record<string, { url: string; headers: Record<string, string> }> };
      for (const name of ["tools", "plain"]) {
        const r = await fetch(cfg.mcpServers[name]!.url, { headers: cfg.mcpServers[name]!.headers });
        if (name === "tools") answer = { status: r.status, body: await r.json() };
      }
    },
    { tmpRoot: root, mcpAllowedHosts: undefined, log: (l) => log.push(l) } as never,
  );
  return answer;
}

describe("a stub MCP server sees who asked (the worker)", () => {
  it("two turns by two people: each oid is the person's own; a job turn has no oid; a server that did not opt in gets nothing new", async () => {
    const log: string[] = [];
    const a = await turn({ user: OID_A, channel: "teams", channelRef: ref }, log);
    const b = await turn({ user: OID_B, channel: "teams", channelRef: { ...ref, fromAad: OID_B } }, log);
    const j = await turn({ user: "-", channel: "job" }, log);
    expect([a, b]).toEqual([{ status: 200, body: { tools: ["lookup"] } }, { status: 200, body: { tools: ["lookup"] } }]);
    expect(j).toEqual({ status: 403, body: { error: "no_caller" } });
    const toolsCalls = s.seen.filter((h) => h["x-tonoman-caller-channel"] !== undefined || h["x-tonoman-caller-oid"] !== undefined);
    // 3 calls to `tools` (they carry the channel); the 3 calls to `plain` carry none of the family.
    expect(toolsCalls).toHaveLength(3);
    expect(toolsCalls[0]).toMatchObject({ "x-tonoman-caller-oid": OID_A, "x-tonoman-caller-tid": TID, "x-tonoman-caller-channel": "teams", authorization: `Bearer ${BEARER}` });
    expect(toolsCalls[1]).toMatchObject({ "x-tonoman-caller-oid": OID_B });
    expect(toolsCalls[2]!["x-tonoman-caller-oid"]).toBeUndefined();
    expect(toolsCalls[2]).toMatchObject({ "x-tonoman-caller-channel": "job" });
    expect(s.seen.filter((h) => Object.keys(h).some((k) => k.startsWith("x-tonoman-caller-")))).toHaveLength(3);
    expect(s.seen).toHaveLength(6);
    expect(s.seen.every((h) => h["x-tonoman-caller-email"] === undefined)).toBe(true);
    // The log says sent or none, never a value.
    expect(log).toEqual(["caller identity: sent", "caller identity: sent", "caller identity: none"]);
    expect(log.join(" ")).not.toMatch(new RegExp(`${OID_A}|${OID_B}|${TID}`));
  });

  it("the Teams fallback id and a user `-` on Teams send no oid: the server answers no_caller", async () => {
    expect(await turn({ user: "29:1AbCdEf", channel: "teams", channelRef: ref })).toEqual({ status: 403, body: { error: "no_caller" } });
    expect(await turn({ user: "-", channel: "teams", channelRef: ref })).toEqual({ status: 403, body: { error: "no_caller" } });
    expect(s.seen.filter((h) => h["x-tonoman-caller-oid"] !== undefined)).toHaveLength(0);
  });

  it("no valid tenant means no oid, and the log says none (Cloud #577)", async () => {
    const log: string[] = [];
    expect(await turn({ user: OID_A, channel: "teams" }, log)).toEqual({ status: 403, body: { error: "no_caller" } });
    expect(await turn({ user: OID_A, channel: "teams", channelRef: { tenantId: "x" } }, log)).toEqual({ status: 403, body: { error: "no_caller" } });
    expect(log).toEqual(["caller identity: none", "caller identity: none"]);
    expect(s.seen.filter((h) => h["x-tonoman-caller-oid"] !== undefined || h["x-tonoman-caller-tid"] !== undefined)).toHaveLength(0);
  });

  it("a person the server does not list gets not_listed; a tenant it does not allow gets tenant_not_allowed", async () => {
    const stranger = "cccccccc-dddd-4eee-8fff-000000000000";
    expect(await turn({ user: stranger, channel: "teams", channelRef: { tenantId: TID } })).toEqual({ status: 403, body: { error: "not_listed" } });
    expect(await turn({ user: OID_A, channel: "teams", channelRef: { tenantId: "dddddddd-eeee-4fff-8000-111111111111" } })).toEqual({ status: 403, body: { error: "tenant_not_allowed" } });
  });

  it("the runtime's value wins: a caller header that came in the claim is dropped, for every server, and replaced for an opted-in one", async () => {
    await turn({ user: OID_A, channel: "teams", channelRef: ref, extraHeaders: { "X-Tonoman-Caller-Oid": OID_B, "x-tonoman-caller-email": "x@example.test" } });
    const calls = s.seen;
    expect(calls.map((h) => h["x-tonoman-caller-oid"])).toEqual([OID_A, undefined]);
    expect(calls.every((h) => h["x-tonoman-caller-email"] === undefined)).toBe(true);
  });

  it("nothing is left on disk after the turn", async () => {
    await turn({ user: OID_A, channel: "teams", channelRef: ref });
    expect(await fs.readdir(root)).toEqual([]);
  });
});
