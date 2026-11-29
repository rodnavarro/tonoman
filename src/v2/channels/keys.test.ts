import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { makeTestDb, type TestDb } from "../db/testdb";
import { queueConversation, channelConversation } from "./keys";
import { startInboundReceiver } from "./slacklock";
import type { Connector, Envelope } from "../../core/contracts";

describe("the conversation key of a channel", () => {
  it("a Slack key belongs to one agent: the agent's id goes in front, and comes off before the channel sees it", () => {
    const q = queueConversation("slack", "nova", "T1:C9:1.5");
    expect(q).toBe("nova:T1:C9:1.5");
    expect(channelConversation("slack", "nova", q)).toBe("T1:C9:1.5");
  });
  it("two agents in one Slack channel get two keys", () => {
    expect(queueConversation("slack", "a", "T1:C9")).not.toBe(queueConversation("slack", "b", "T1:C9"));
  });
  it("other channels keep their key (Teams ids are per bot, Hub keys already hold the agent)", () => {
    expect(queueConversation("teams", "nova", "a:1conv")).toBe("a:1conv");
    expect(channelConversation("teams", "a", "a:1conv")).toBe("a:1conv");
    expect(channelConversation("hub", "nova", "hub:nova:u")).toBe("hub:nova:u");
  });
  it("a Slack key without the agent's prefix is left as it is", () => {
    expect(channelConversation("slack", "nova", "T1:C9")).toBe("T1:C9");
  });
});

let t: TestDb;
beforeAll(async () => { t = await makeTestDb("keys"); });
afterAll(async () => { await t.drop(); });
beforeEach(async () => {
  for (const tb of ["message", "turn", "work", "conversation", "agent", "pool"]) await t.pool.query(`DELETE FROM ${tb}`);
  await t.pool.query("INSERT INTO pool (id, name) VALUES ('p1','one'), ('p2','two')");
});
const until = async (f: () => boolean | Promise<boolean>, ms = 5000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await f()) return; await new Promise((r) => setTimeout(r, 25)); }
  throw new Error("timeout");
};
/** A connector that yields the given envelopes, then waits for the abort. */
const feed = (envs: Envelope[]): Connector => ({
  name: () => "slack",
  reply: () => { throw new Error("not used"); },
  async *receive(signal: AbortSignal) {
    for (const e of envs) yield e;
    await new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true }));
  },
} as unknown as Connector);
const env = (text: string): Envelope => ({ channel: "slack", conversation: "T1:C9", user: "U1", text, mediaPaths: [] });

describe("inbound receivers", () => {
  it("two agents in two pools, in one Slack channel: each gets its own conversation", async () => {
    const a = startInboundReceiver(t.pool, { poolId: "p1", agentId: "a", lockKey: "slack:a", connector: feed([env("hi")]), retryMs: 50 });
    const b = startInboundReceiver(t.pool, { poolId: "p2", agentId: "b", lockKey: "slack:b", connector: feed([env("hi")]), retryMs: 50 });
    await until(async () => (await t.pool.query("SELECT count(*)::int n FROM conversation")).rows[0].n === 2);
    expect((await t.pool.query("SELECT id, agent_id, pool_id FROM conversation ORDER BY id")).rows).toEqual([
      { id: "a:T1:C9", agent_id: "a", pool_id: "p1" },
      { id: "b:T1:C9", agent_id: "b", pool_id: "p2" },
    ]);
    await a.stop(); await b.stop();
  });

  it("a message the queue refuses is logged, and the receiver goes on with the next one", async () => {
    // An envelope the queue cannot take (no text) must not end the receiver. A pool guard that refuses a key (409) acts the same way.
    const log: string[] = [];
    const first = { ...env("refused"), text: undefined as unknown as string };
    const second = { ...env("fine"), conversation: "T1:C8" };
    const r = startInboundReceiver(t.pool, { poolId: "p1", agentId: "a", lockKey: "slack:a", connector: feed([first, second]), retryMs: 50, log: (l) => log.push(l) });
    await until(async () => (await t.pool.query("SELECT count(*)::int n FROM message WHERE text = 'fine'")).rows[0].n === 1);
    expect(log.some((l) => l.includes("slack:a") && l.includes("T1:C9"))).toBe(true);
    expect(r.holding()).toBe(true); // the same receiver, not a new attempt
    await r.stop();
  });
});
