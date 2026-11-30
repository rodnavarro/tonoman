import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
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
