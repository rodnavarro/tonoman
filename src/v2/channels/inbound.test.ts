import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 }); // these tests share one Postgres with other test files and wait for real scans
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import fixture from "../worker/fixtures/cloud-agent-row.json";
import { makeTestDb, type TestDb } from "../db/testdb";
import { SlackConnector } from "../../connector/slack";
import { slackAgentsOf, startSlackInbound } from "./inbound";

let t: TestDb;
beforeAll(async () => { t = await makeTestDb("inbound"); });
afterAll(async () => { await t.drop(); });
beforeEach(async () => {
  for (const tb of ["message", "turn", "work", "conversation", "agent", "pool"]) await t.pool.query(`DELETE FROM ${tb}`);
  await t.pool.query("INSERT INTO pool (id, name) VALUES ('p1','one')");
});

class FakeSocket {
  static all: FakeSocket[] = [];
  readonly sent: string[] = [];
  onmessage?: (ev: { data: string }) => void;
  onclose?: () => void;
  onerror?: () => void;
  constructor(public readonly url: string) { FakeSocket.all.push(this); }
  send(s: string) { this.sent.push(s); }
  close() { this.onclose?.(); }
  push(frame: unknown) { this.onmessage?.({ data: JSON.stringify(frame) }); }
}
const fetchImpl = (async (url: string) => {
  const m = String(url).split("/").pop()!;
  const body = m === "apps.connections.open" ? { ok: true, url: "wss://x.invalid/l" } : m === "auth.test" ? { ok: true, user_id: "UBOT" } : { ok: true };
  return { json: async () => body } as unknown as Response;
}) as unknown as typeof fetch;
const until = async (f: () => boolean | Promise<boolean>, ms = 5000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await f()) return; await new Promise((r) => setTimeout(r, 25)); }
  throw new Error("timeout");
};
const addAgent = (id: string, config: object) => t.pool.query("INSERT INTO agent (id, pool_id, config) VALUES ($1,'p1',$2)", [id, JSON.stringify({ config })]);

describe("slackAgentsOf", () => {
  it("picks the Slack agents that have both tokens, from the config or the environment", () => {
    const rows = [
      { id: "a", pool_id: "p1", config: { config: { channel: "slack", slack: { app_token: "xapp-a", bot_token: "xoxb-a" } } } },
      { id: "b", pool_id: "p1", config: { config: { channel: "slack" } } },
      { id: "c", pool_id: "p1", config: { config: { channel: "teams" } } },
      { id: "d", pool_id: "p1", config: { instructions: "job only" } },
    ];
    expect(slackAgentsOf(rows, {}).map((a) => a.id)).toEqual(["a"]);
    expect(slackAgentsOf(rows, { SLACK_APP_TOKEN: "xapp-e", SLACK_BOT_TOKEN: "xoxb-e" }).map((a) => a.id)).toEqual(["a", "b"]); // one agent without tokens: it uses the environment
  });
});

describe("slackAgentsOf, the environment tokens", () => {
  const env = { SLACK_APP_TOKEN: "xapp-e", SLACK_BOT_TOKEN: "xoxb-e" };
  const bare = (id: string) => ({ id, pool_id: "p1", config: { config: { channel: "slack" } } });
  it("gives them to one agent that has none, never to two (two sockets on one Slack app lose messages)", () => {
    expect(slackAgentsOf([bare("a")], env).map((a) => a.id)).toEqual(["a"]);
    expect(slackAgentsOf([bare("a"), bare("b")], env)).toEqual([]);
  });
  it("an agent with its own tokens does not count against the one that uses the environment", () => {
    const own = { id: "own", pool_id: "p1", config: { config: { channel: "slack", slack: { app_token: "xapp-o", bot_token: "xoxb-o" } } } };
    expect(slackAgentsOf([own, bare("a")], env).map((a) => a.id)).toEqual(["own", "a"]);
  });
});

describe("startSlackInbound", () => {
  it("starts a receiver for a Slack agent, queues what Slack sends, and stops one that left the roster", async () => {
    await addAgent("bot", { channel: "slack", slack: { app_token: "xapp-1", bot_token: "xoxb-1" } });
    const inbound = startSlackInbound(t.pool, {
      env: {}, scanMs: 50, retryMs: 50,
      makeConnector: (a) => new SlackConnector({ appToken: a.appToken, botToken: a.botToken, fetchImpl, socketImpl: FakeSocket as unknown as typeof WebSocket }),
    });
    await until(() => FakeSocket.all.length > 0);
    FakeSocket.all.at(-1)!.push({ type: "events_api", envelope_id: "e1", payload: { team_id: "T1", event: { type: "app_mention", channel: "C9", user: "U7", text: "<@UBOT> hi", ts: "1.1" } } });
    await until(async () => (await t.pool.query("SELECT count(*)::int n FROM message")).rows[0].n === 1);
    expect((await t.pool.query("SELECT agent_id, pool_id, channel FROM conversation")).rows[0]).toMatchObject({ agent_id: "bot", pool_id: "p1", channel: "slack" });
    expect(inbound.running()).toEqual(["bot"]);
    await t.pool.query("DELETE FROM agent WHERE id = 'bot'");
    await until(() => inbound.running().length === 0);
    await inbound.stop();
  });

  it("an agent the roster disabled has no socket, and its lock is free again", async () => {
    await addAgent("bot", { channel: "slack", slack: { app_token: "xapp-1", bot_token: "xoxb-1" } });
    const make = (a: Parameters<NonNullable<Parameters<typeof startSlackInbound>[1]["makeConnector"]>>[0]) =>
      new SlackConnector({ appToken: a.appToken, botToken: a.botToken, fetchImpl, socketImpl: FakeSocket as unknown as typeof WebSocket });
    const inbound = startSlackInbound(t.pool, { env: {}, scanMs: 50, retryMs: 50, makeConnector: make });
    await until(() => inbound.running().includes("bot"));
    const held = () => t.pool.query("SELECT count(*)::int n FROM pg_locks WHERE locktype = 'advisory' AND granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())").then((r) => r.rows[0].n as number);
    await until(async () => (await held()) === 1);
    await t.pool.query("UPDATE agent SET enabled = false WHERE id = 'bot'");
    await until(() => inbound.running().length === 0);
    await until(async () => (await held()) === 0);
    await inbound.stop();
  });
});

// A Cloud row is the raw entry that Cloud serves. Its channel tokens are refs ("<secret>:<key>"), read from a mounted directory.
describe("Cloud Slack agents: tokens by reference", () => {
  const cloud = (id: string, over: Record<string, unknown> = {}) => ({ id, pool_id: "p1", source: "cloud", config: { ...fixture.config, guid: id, channel: "slack", botTokenRef: `${id}:BOT`, appTokenRef: `${id}:APP`, ...over } });
  const tokens = (m: Record<string, [string, string]>) => new Map(Object.entries(m).map(([k, [bot, app]]) => [k, { bot, app }]));

  it("two Cloud agents, each with its own tokens, are both listed with them (the env tokens are not used)", () => {
    const rows = [cloud("ga"), cloud("gb")];
    const got = slackAgentsOf(rows, { SLACK_APP_TOKEN: "xapp-e", SLACK_BOT_TOKEN: "xoxb-e" }, tokens({ ga: ["xoxb-a", "xapp-a"], gb: ["xoxb-b", "xapp-b"] }));
    expect(got.map((a) => [a.id, a.botToken, a.appToken])).toEqual([["ga", "xoxb-a", "xapp-a"], ["gb", "xoxb-b", "xapp-b"]]);
  });
  it("a Cloud agent whose ref could not be read is skipped, and does not get the env tokens or count as the bare agent", () => {
    const env = { SLACK_APP_TOKEN: "xapp-e", SLACK_BOT_TOKEN: "xoxb-e" };
    const file = { id: "f", pool_id: "p1", config: { config: { channel: "slack" } } }; // the one bare agent: it takes the env tokens
    const got = slackAgentsOf([cloud("gx"), file], env, tokens({ gx: ["", "xapp-x"] }));
    expect(got.map((a) => [a.id, a.botToken])).toEqual([["f", "xoxb-e"]]);
  });
  it("a Cloud agent with no refs is a bare agent: one of them takes the env tokens, two take none", () => {
    const env = { SLACK_APP_TOKEN: "xapp-e", SLACK_BOT_TOKEN: "xoxb-e" };
    const bare = (id: string) => cloud(id, { botTokenRef: null, appTokenRef: null });
    expect(slackAgentsOf([bare("g1")], env, tokens({})).map((a) => a.id)).toEqual(["g1"]);
    expect(slackAgentsOf([bare("g1"), bare("g2")], env, tokens({}))).toEqual([]);
  });
  it("a Cloud agent of another channel, or with a Slack channel but no Slack, is not listed; the allowed users come from the entry", () => {
    expect(slackAgentsOf([cloud("gt", { channel: "teams" })], {}, tokens({ gt: ["b", "a"] }))).toEqual([]);
    expect(slackAgentsOf([cloud("ga", { allowedUsers: ["U1"] })], {}, tokens({ ga: ["b", "a"] }))[0].allowedUsers).toEqual(["U1"]);
  });
});

describe("startSlackInbound with Cloud agents", () => {
  let dir: string;
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "inbound-secrets-"));
    for (const [secret, key, v] of [["ga", "BOT", "xoxb-AAA"], ["ga", "APP", "xapp-AAA"], ["gb", "BOT", "xoxb-BBB"], ["gb", "APP", "xapp-BBB"]]) {
      fs.mkdirSync(path.join(dir, secret), { recursive: true });
      fs.writeFileSync(path.join(dir, secret, key), v + String.fromCharCode(10));
    }
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
  const addCloud = (id: string, over: Record<string, unknown> = {}) =>
    t.pool.query("INSERT INTO agent (id, pool_id, source, config) VALUES ($1,'p1','cloud',$2)", [id, JSON.stringify({ ...fixture.config, guid: id, channel: "slack", botTokenRef: `${id}:BOT`, appTokenRef: `${id}:APP`, ...over })]);

  it("each Cloud agent gets its own socket with its own tokens, read by the runtime from its mount; one with an unreadable ref is skipped, and the log names the ref and no token", async () => {
    await addCloud("ga");
    await addCloud("gb");
    await addCloud("gx", { botTokenRef: "gx:MISSING", appTokenRef: "gx:APP" });
    const made: { id: string; app: string; bot: string }[] = [];
    const log: string[] = [];
    const inbound = startSlackInbound(t.pool, {
      env: { SLACK_APP_TOKEN: "xapp-e", SLACK_BOT_TOKEN: "xoxb-e" },
      secretsDir: dir, scanMs: 50, retryMs: 50, log: (l) => log.push(l),
      makeConnector: (a) => (made.push({ id: a.id, app: a.appToken, bot: a.botToken }), new SlackConnector({ appToken: a.appToken, botToken: a.botToken, fetchImpl, socketImpl: FakeSocket as unknown as typeof WebSocket })),
    });
    await until(() => inbound.running().length === 2);
    await new Promise((r) => setTimeout(r, 300)); // several scans
    expect(inbound.running().sort()).toEqual(["ga", "gb"]);
    expect(made.sort((x, y) => x.id.localeCompare(y.id))).toEqual([{ id: "ga", app: "xapp-AAA", bot: "xoxb-AAA" }, { id: "gb", app: "xapp-BBB", bot: "xoxb-BBB" }]);
    const text = log.join(String.fromCharCode(10));
    expect(text).toContain("gx:MISSING");
    expect(text).not.toMatch(/xoxb|xapp/);
    expect(log.filter((l) => l.includes("gx:MISSING")).length).toBe(1); // said once, not at each scan
    // Each agent's socket is under its own lock (one key for each agent id).
    const held = (await t.pool.query("SELECT count(*)::int n FROM pg_locks WHERE locktype = 'advisory' AND granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())")).rows[0].n;
    expect(held).toBe(2);
    await inbound.stop();
  });

  it("a message on a Cloud agent's socket is queued under that agent, in its pool", async () => {
    await addCloud("ga");
    FakeSocket.all.length = 0;
    const inbound = startSlackInbound(t.pool, {
      env: {}, secretsDir: dir, scanMs: 50, retryMs: 50,
      makeConnector: (a) => new SlackConnector({ appToken: a.appToken, botToken: a.botToken, fetchImpl, socketImpl: FakeSocket as unknown as typeof WebSocket }),
    });
    await until(() => FakeSocket.all.length > 0);
    FakeSocket.all.at(-1)!.push({ type: "events_api", envelope_id: "e9", payload: { team_id: "T1", event: { type: "app_mention", channel: "C9", user: "U7", text: "<@UBOT> hi", ts: "1.1" } } });
    await until(async () => (await t.pool.query("SELECT count(*)::int n FROM message")).rows[0].n === 1);
    expect((await t.pool.query("SELECT agent_id, pool_id, channel FROM conversation")).rows[0]).toMatchObject({ agent_id: "ga", pool_id: "p1", channel: "slack" });
    await inbound.stop();
  });

  it("a ref that is fixed later starts the agent at a later scan", async () => {
    await addCloud("gl", { botTokenRef: "gl:BOT", appTokenRef: "gl:APP" });
    const inbound = startSlackInbound(t.pool, {
      env: {}, secretsDir: dir, scanMs: 50, retryMs: 50,
      makeConnector: (a) => new SlackConnector({ appToken: a.appToken, botToken: a.botToken, fetchImpl, socketImpl: FakeSocket as unknown as typeof WebSocket }),
    });
    await new Promise((r) => setTimeout(r, 200));
    expect(inbound.running()).toEqual([]);
    fs.mkdirSync(path.join(dir, "gl"), { recursive: true });
    fs.writeFileSync(path.join(dir, "gl", "BOT"), "xoxb-L");
    fs.writeFileSync(path.join(dir, "gl", "APP"), "xapp-L");
    await until(() => inbound.running().includes("gl"));
    await inbound.stop();
  });
});

// A Slack app made in the Hub stores `registry:` refs. runtime-api asks Cloud for their values (cloud/refs.ts); the receiver opens the socket with them.
describe("startSlackInbound with registry refs (a Slack app made in the Hub)", () => {
  let dir: string;
  beforeAll(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "inbound-reg-")); });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
  const addReg = (id: string, pool = "p1", over: Record<string, unknown> = {}) =>
    t.pool.query("INSERT INTO agent (id, pool_id, source, config) VALUES ($1,$2,'cloud',$3)", [id, pool, JSON.stringify({ ...fixture.config, guid: id, channel: "slack", botTokenRef: `registry:slack.bot-token:${id}`, appTokenRef: `registry:slack.app-token:${id}`, ...over })]);
  /** A stand-in for RegistryRefs: it knows the values of some agents, and records who it was asked about. */
  const fakeRefs = (values: Record<string, { botToken?: string; appToken?: string }>) => {
    const asked: { pool: string; ids: string[] }[] = [];
    return {
      asked,
      resolve: async (pool: string, rows: { id: string }[]) => {
        asked.push({ pool, ids: rows.map((r) => r.id) });
        return new Map(rows.filter((r) => values[r.id]).map((r) => [r.id, values[r.id]]));
      },
    };
  };
  const make = (made: { id: string; app: string; bot: string }[]) => (a: { id: string; appToken: string; botToken: string }) => (made.push({ id: a.id, app: a.appToken, bot: a.botToken }), new SlackConnector({ appToken: a.appToken, botToken: a.botToken, fetchImpl, socketImpl: FakeSocket as unknown as typeof WebSocket }));

  it("two Hub-made agents each get their own socket, with the values Cloud gave; one that Cloud did not resolve is skipped, and no value is in the log", async () => {
    await addReg("ga");
    await addReg("gb");
    await addReg("gx");
    await t.pool.query("INSERT INTO pool (id, name) VALUES ('p2','two') ON CONFLICT DO NOTHING");
    await addReg("gother", "p2");
    const refs = fakeRefs({ ga: { botToken: "xoxb-REG-a", appToken: "xapp-REG-a" }, gb: { botToken: "xoxb-REG-b", appToken: "xapp-REG-b" }, gx: { botToken: "xoxb-REG-x" }, gother: { botToken: "xoxb-REG-o", appToken: "xapp-REG-o" } });
    const made: { id: string; app: string; bot: string }[] = [];
    const log: string[] = [];
    const inbound = startSlackInbound(t.pool, { env: { SLACK_APP_TOKEN: "xapp-e", SLACK_BOT_TOKEN: "xoxb-e" }, refs, scanMs: 50, retryMs: 50, log: (l) => log.push(l), makeConnector: make(made) });
    await until(() => inbound.running().length === 3).catch((e) => { throw new Error(e.message + " running=" + inbound.running() + " log=" + log.join(" / ") + " asked=" + JSON.stringify(refs.asked)); });
    await new Promise((r) => setTimeout(r, 200));
    expect(inbound.running().sort()).toEqual(["ga", "gb", "gother"]); // gx has no app token: skipped, and it does not get the env tokens
    expect(made.filter((m) => m.id === "ga")[0]).toEqual({ id: "ga", app: "xapp-REG-a", bot: "xoxb-REG-a" });
    expect(made.filter((m) => m.id === "gb")[0]).toEqual({ id: "gb", app: "xapp-REG-b", bot: "xoxb-REG-b" });
    // The refs were asked for each pool, with that pool's own rows only.
    for (const a of refs.asked) expect(a.ids.every((id) => (a.pool === "p1" ? id !== "gother" : id === "gother"))).toBe(true);
    expect(log.join(String.fromCharCode(10))).not.toMatch(/REG-/);
    await inbound.stop();
  });

  it("a mounted ref and a registry ref together, and refs that fail (Cloud down: no values) do not stop the agents that need none", async () => {
    await addReg("gm", "p1", { botTokenRef: "gm:BOT", appTokenRef: "gm:APP" }); // a mounted pair
    await addReg("gr"); // registry pair, and Cloud gives nothing
    fs.mkdirSync(path.join(dir, "gm"), { recursive: true });
    fs.writeFileSync(path.join(dir, "gm", "BOT"), "xoxb-MNT");
    fs.writeFileSync(path.join(dir, "gm", "APP"), "xapp-MNT");
    const refs = { resolve: async () => { throw new Error("cloud is down"); } };
    const made: { id: string; app: string; bot: string }[] = [];
    const inbound = startSlackInbound(t.pool, { env: {}, refs, secretsDir: dir, scanMs: 50, retryMs: 50, makeConnector: make(made) });
    await until(() => inbound.running().includes("gm"));
    expect(inbound.running()).toEqual(["gm"]);
    expect(made[0]).toEqual({ id: "gm", app: "xapp-MNT", bot: "xoxb-MNT" });
    await inbound.stop();
  });

  it("without refs (no Cloud), a registry ref gives no socket, as before", async () => {
    await addReg("ga");
    const inbound = startSlackInbound(t.pool, { env: {}, scanMs: 50, retryMs: 50 });
    await new Promise((r) => setTimeout(r, 250));
    expect(inbound.running()).toEqual([]);
    await inbound.stop();
  });
});

// The workspace of each frame: an agent whose Slack team id is known drops a frame of another team (the connector does it; the receiver gives it the id).
describe("the Slack team id of an agent", () => {
  it("slackAgentsOf carries it, from the entry of a Cloud agent and from the config of a file agent, and leaves it out when there is none", () => {
    const cloud = (id: string, over: Record<string, unknown>) => ({ id, pool_id: "p1", source: "cloud", config: { ...fixture.config, guid: id, channel: "slack", botTokenRef: "x:B", appTokenRef: "x:A", ...over } });
    const toks = new Map([["c1", { bot: "b", app: "a" }], ["c2", { bot: "b2", app: "a2" }]]);
    const out = slackAgentsOf([cloud("c1", { teamId: "T-ONE" }), cloud("c2", { teamId: undefined, slack: undefined })], {}, toks);
    expect(out.find((a) => a.id === "c1")?.teamId).toBe("T-ONE");
    const file = slackAgentsOf([{ id: "f1", pool_id: "p1", config: { config: { channel: "slack", slack: { app_token: "xapp-1", bot_token: "xoxb-1", team_id: "T-FILE" } } } }], {});
    expect(file[0].teamId).toBe("T-FILE");
    const none = slackAgentsOf([{ id: "f2", pool_id: "p1", config: { config: { channel: "slack", slack: { app_token: "xapp-2", bot_token: "xoxb-2" } } } }], {});
    expect(none[0].teamId).toBeUndefined();
  });
  it("connectorOptions gives the connector the team id, and a drop is said by agent, rate limited, with no team and no token in the line", async () => {
    const { connectorOptions } = await import("./inbound");
    const log: string[] = [];
    let now = 1_000_000;
    const o = connectorOptions({ id: "ga", poolId: "p1", appToken: "xapp-SECRET-1", botToken: "xoxb-SECRET-2", teamId: "T-ONE" }, (l) => log.push(l), () => now);
    expect(o.expectedTeam).toBe("T-ONE");
    o.onForeignTeam!();
    o.onForeignTeam!();
    now += 61_000;
    o.onForeignTeam!();
    expect(log).toHaveLength(2); // once for a minute
    expect(log[0]).toContain("ga");
    expect(log.join(" ")).not.toMatch(/SECRET|T-ONE/);
    expect(connectorOptions({ id: "gb", poolId: "p1", appToken: "a", botToken: "b" }, () => {}).expectedTeam).toBeUndefined();
  });
  it("a changed team id restarts the receiver (it is part of the key)", async () => {
    const reg = (team: string) => t.pool.query("UPDATE agent SET config = jsonb_set(config, '{teamId}', to_jsonb($1::text)) WHERE id = 'gt'", [team]);
    await t.pool.query("INSERT INTO agent (id, pool_id, source, config) VALUES ('gt','p1','cloud',$1)", [JSON.stringify({ ...fixture.config, guid: "gt", channel: "slack", teamId: "T-A", botTokenRef: "registry:slack.bot-token:gt", appTokenRef: "registry:slack.app-token:gt" })]);
    const refs = { resolve: async (_p: string, rows: { id: string }[]) => new Map(rows.map((r) => [r.id, { botToken: "xoxb-1", appToken: "xapp-1" }])) };
    const made: (string | undefined)[] = [];
    const inbound = startSlackInbound(t.pool, { env: {}, refs, scanMs: 50, retryMs: 50, makeConnector: (a) => (made.push(a.teamId), new SlackConnector({ appToken: a.appToken, botToken: a.botToken, fetchImpl, socketImpl: FakeSocket as unknown as typeof WebSocket })) });
    await until(() => made.length >= 1);
    await reg("T-B");
    await until(() => made.length >= 2);
    expect(made.slice(0, 2)).toEqual(["T-A", "T-B"]);
    await inbound.stop();
  });
});

// Two sockets on one Slack app lose messages (Slack splits the events between them). The first agent of an app keeps its socket, the others do not get one.
describe("two agents of one Slack app", () => {
  const ag = (id: string, pool: string, app: string) => ({ id, poolId: pool, appToken: app, botToken: "xoxb-" + id });
  it("slackAgentsOf is not changed; dedupeByApp keeps the first agent of an app in a pool, in the order given, and says who was skipped, never the token", async () => {
    const { dedupeByApp } = await import("./inbound");
    const said: string[] = [];
    const kept = dedupeByApp([ag("a", "p1", "xapp-SAME-1"), ag("b", "p1", "xapp-SAME-1"), ag("c", "p1", "xapp-OTHER"), ag("d", "p1", "xapp-SAME-1")], (l) => said.push(l));
    expect(kept.map((x) => x.id)).toEqual(["a", "c"]);
    expect(said).toHaveLength(2);
    expect(said[0]).toContain("b");
    expect(said[0]).toContain("a"); // who keeps the app
    expect(said.join(" ")).not.toMatch(/SAME|OTHER|xapp/);
  });
  it("the same token in another pool is another app of this runtime: both keep their sockets", async () => {
    const { dedupeByApp } = await import("./inbound");
    expect(dedupeByApp([ag("a", "p1", "xapp-X"), ag("b", "p2", "xapp-X")], () => {}).map((x) => x.id)).toEqual(["a", "b"]);
  });
  it("agents with different tokens are all kept, and the input is not changed", async () => {
    const { dedupeByApp } = await import("./inbound");
    const input = [ag("a", "p1", "t1"), ag("b", "p1", "t2")];
    expect(dedupeByApp(input, () => {})).toEqual(input);
  });

  it("in a scan: two Hub-made agents whose refs give one app token get ONE socket, the first by id; the other is said once, without the token; when the first is gone the second takes over", async () => {
    const reg = (id: string) => t.pool.query("INSERT INTO agent (id, pool_id, source, config) VALUES ($1,'p1','cloud',$2)", [id, JSON.stringify({ ...fixture.config, guid: id, channel: "slack", botTokenRef: `registry:slack.bot-token:${id}`, appTokenRef: `registry:slack.app-token:${id}` })]);
    await reg("ga");
    await reg("gb");
    const values = { ga: { botToken: "xoxb-A", appToken: "xapp-SHARED-SECRET" }, gb: { botToken: "xoxb-B", appToken: "xapp-SHARED-SECRET" } };
    const refs = { resolve: async (_p: string, rows: { id: string }[]) => new Map(rows.filter((r) => (values as Record<string, unknown>)[r.id]).map((r) => [r.id, (values as Record<string, { botToken: string; appToken: string }>)[r.id]])) };
    const made: string[] = [];
    const log: string[] = [];
    const inbound = startSlackInbound(t.pool, {
      env: {}, refs, scanMs: 50, retryMs: 50, log: (l) => log.push(l),
      makeConnector: (a) => (made.push(a.id), new SlackConnector({ appToken: a.appToken, botToken: a.botToken, fetchImpl, socketImpl: FakeSocket as unknown as typeof WebSocket })),
    });
    await until(() => inbound.running().length >= 1);
    await new Promise((r) => setTimeout(r, 300));
    expect(inbound.running()).toEqual(["ga"]);
    expect(made).toEqual(["ga"]);
    expect(log.filter((l) => l.includes("gb")).length).toBe(1); // said once, not at each scan
    expect(log.join(" ")).not.toContain("SHARED-SECRET");
    await t.pool.query("UPDATE agent SET enabled = false WHERE id = 'ga'");
    await until(() => inbound.running().includes("gb"));
    expect(inbound.running()).toEqual(["gb"]);
    await inbound.stop();
  });
});
