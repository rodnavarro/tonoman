import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { makeTestDb, type TestDb } from "../db/testdb";
import type { Connector, Envelope } from "../../core/contracts";
import { startInboundReceiver } from "./slacklock";
import { Pool } from "pg";

let t: TestDb;
beforeAll(async () => { t = await makeTestDb("slacklock"); });
afterAll(async () => { await t.drop(); });
beforeEach(async () => {
  for (const tb of ["message", "turn", "work", "conversation", "agent", "pool"]) await t.pool.query(`DELETE FROM ${tb}`);
  await t.pool.query("INSERT INTO pool (id, name) VALUES ('p1','one')");
});

/** A connector whose receive() yields what the test pushes, until aborted. */
function fakeConnector() {
  const queue: Envelope[] = [];
  let wake: (() => void) | undefined;
  let running = 0;
  const c = {
    name: () => "slack",
    reply: () => { throw new Error("not used"); },
    async *receive(signal: AbortSignal) {
      running++;
      try {
        while (!signal.aborted) {
          const e = queue.shift();
          if (e) { yield e; continue; }
          await new Promise<void>((r) => { wake = r; signal.addEventListener("abort", () => r(), { once: true }); });
        }
      } finally { running--; }
    },
  } as unknown as Connector;
  return { c, push: (e: Envelope) => { queue.push(e); wake?.(); }, running: () => running };
}
const env = (text: string): Envelope => ({ channel: "slack", conversation: "C1", user: "U1", text, mediaPaths: [] });
const until = async (f: () => boolean | Promise<boolean>, ms = 5000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await f()) return; await new Promise((r) => setTimeout(r, 25)); }
  throw new Error("timeout");
};
const opts = { poolId: "p1", agentId: "bot", lockKey: "slack:bot", retryMs: 50 };
const count = async () => (await t.pool.query("SELECT count(*)::int n FROM message")).rows[0].n as number;

describe("inbound receiver under an advisory lock", () => {
  it("only the lock holder receives, and each envelope is queued", async () => {
    const a = fakeConnector(), b = fakeConnector();
    const ra = startInboundReceiver(t.pool, { ...opts, connector: a.c });
    await until(() => ra.holding());
    const rb = startInboundReceiver(t.pool, { ...opts, connector: b.c });
    await new Promise((r) => setTimeout(r, 300));
    expect(rb.holding()).toBe(false);
    expect(a.running()).toBe(1);
    expect(b.running()).toBe(0);
    a.push(env("hello"));
    await until(async () => (await count()) === 1);
    expect((await t.pool.query("SELECT agent_id, channel FROM conversation WHERE id='bot:C1'")).rows[0]).toEqual({ agent_id: "bot", channel: "slack" });
    await ra.stop(); await rb.stop();
  });

  it("a standby takes over when the holder stops", async () => {
    const a = fakeConnector(), b = fakeConnector();
    const ra = startInboundReceiver(t.pool, { ...opts, connector: a.c });
    await until(() => ra.holding());
    const rb = startInboundReceiver(t.pool, { ...opts, connector: b.c });
    await ra.stop();
    await until(() => rb.holding());
    b.push(env("after takeover"));
    await until(async () => (await count()) === 1);
    await rb.stop();
  });

  it("a standby takes over when the holder's connection dies", async () => {
    const a = fakeConnector(), b = fakeConnector();
    const ra = startInboundReceiver(t.pool, { ...opts, connector: a.c });
    await until(() => ra.holding());
    const rb = startInboundReceiver(t.pool, { ...opts, connector: b.c });
    // Kill the holder's database connection from outside, as a crash would.
    // Only this test's database: the shared server also holds the advisory locks of other test files.
    await t.pool.query("SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype='advisory' AND granted AND pid <> pg_backend_pid() AND database = (SELECT oid FROM pg_database WHERE datname = current_database())");
    await until(() => rb.holding());
    await until(() => !ra.holding() || rb.holding());
    expect(a.running()).toBe(0);
    await ra.stop(); await rb.stop();
  });

  it("holders do not use the pool's connections: N holders on a pool of N, a query still answers", async () => {
    const small = new Pool({ connectionString: t.url, max: 3 });
    const rs = [1, 2, 3].map((i) => startInboundReceiver(small, { ...opts, lockKey: `slack:pool${i}`, connector: fakeConnector().c }));
    await until(() => rs.every((r) => r.holding()));
    const started = Date.now();
    await small.query("SELECT 1");
    expect(Date.now() - started).toBeLessThan(1000);
    await Promise.all(rs.map((r) => r.stop()));
    await small.end();
  });

  it("a different key is a different lock", async () => {
    const a = fakeConnector(), b = fakeConnector();
    const ra = startInboundReceiver(t.pool, { ...opts, connector: a.c });
    const rb = startInboundReceiver(t.pool, { ...opts, lockKey: "slack:other", connector: b.c });
    await until(() => ra.holding() && rb.holding());
    await ra.stop(); await rb.stop();
  });
});
