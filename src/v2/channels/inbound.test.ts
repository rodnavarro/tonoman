import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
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
