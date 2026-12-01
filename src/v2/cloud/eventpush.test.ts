// The events of a Hub chat reach Cloud as soon as they are written, NOT after the 25-second long poll (found by channels on a stack: a reply came 21-22 s after the turn ended, because `pushEvents` ran only
// after `client.sync(wait=25)` returned). A separate path wakes when runtime-api writes events, waits a short settle time (a row with a lower id may commit a moment later), and sends them in order, with a backoff
// when Cloud fails; the long poll is untouched. Real Postgres and real timing, a fake Cloud whose `sync` waits as long as the real one.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { makeTestDb, type TestDb } from "../db/testdb";
import { startCloudLink, pushEvents, pushEventsSerial } from "./link";
import { noteEventsWritten, eventsWritten } from "./pushwake";
import { seal } from "./seal";
import { createApi, hashToken } from "../api/server";
import type { CloudClient } from "./client";
vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 });

let t: TestDb;
beforeAll(async () => {
  t = await makeTestDb("eventpush");
});
afterAll(async () => {
  await t.drop();
});
const KEY = "ab".repeat(32);
beforeEach(async () => {
  for (const tb of ["sealed_credential", "cloud_cursor", "run_event", "turn", "message", "work", "conversation", "worker", "agent", "pool"]) await t.pool.query(`DELETE FROM ${tb}`);
  await t.pool.query("INSERT INTO pool (id, name, token_hash) VALUES ('p1','one',$1)", [hashToken("worker-token")]);
  await t.pool.query("INSERT INTO agent (id, pool_id, config) VALUES ('echo','p1','{}')");
  await t.pool.query("INSERT INTO sealed_credential (pool_id, name, sealed) VALUES ('p1','cloud',$1)", [seal("tpc_x", KEY)]);
  await t.pool.query("INSERT INTO conversation (id, agent_id, pool_id, channel) VALUES ('hub:echo:acct','echo','p1','hub')");
});

/** A fake Cloud: `sync` waits like the real long poll (until the link stops, or `syncMs`), the events it is sent are kept with their time. */
function fakeCloud(o: { syncMs?: number; failEvents?: number } = {}) {
  const sent: { at: number; item: string; seqs: number[]; texts: string[]; conversation?: string }[] = [];
  let failures = o.failEvents ?? 0;
  const client = {
    sync: (_since: string, _wait: number, signal?: AbortSignal) =>
      new Promise((resolve) => {
        const timer = setTimeout(() => resolve({ version: "v1", roster: null, items: [] }), o.syncMs ?? 25_000);
        signal?.addEventListener("abort", () => (clearTimeout(timer), resolve({ version: "v1", roster: null, items: [] })), { once: true });
      }),
    ack: async () => ({}),
    runs: async () => ({}),
    heartbeat: async () => ({}),
    trace: async () => ({}),
    history: async () => ({}),
    events: async (_agent: string, item: string, events: { seq: number; body: { text?: string } }[], conversation?: string) => {
      if (failures-- > 0) throw new Error("Cloud is down");
      sent.push({ at: Date.now(), item, seqs: events.map((e) => e.seq), texts: events.map((e) => String(e.body.text ?? "")), conversation });
      return {};
    },
  } as unknown as CloudClient;
  return { client, sent };
}
const turnEnded = async (work: string, text: string, seq = 1) => {
  await t.pool.query("INSERT INTO work (id, kind, pool_id, ref_id, state, started_at, ended_at) VALUES ($1,'turn','p1','hub:echo:acct','done', now(), now()) ON CONFLICT (id) DO NOTHING", [work]);
  await t.pool.query("INSERT INTO run_event (work_id, seq, kind, body) VALUES ($1,$2,'reply',$3)", [work, seq, JSON.stringify({ op: "send", id: String(seq), text })]);
};
const until = async (fn: () => boolean, ms: number) => {
  const t0 = Date.now();
  while (!fn() && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 25));
};

describe("a reply reaches Cloud while the long poll is waiting", () => {
  it("written and announced: it is sent in under 1 second, with its conversation, while `sync` is still in flight (before: after the 25 s poll)", async () => {
    const cloud = fakeCloud();
    const stop = await startCloudLink(t.pool, { sealKey: KEY, version: "t" }, () => cloud.client);
    try {
      await new Promise((r) => setTimeout(r, 300)); // the loop is in its sync
      const t0 = Date.now();
      await turnEnded("w1", "Hello from Echo");
      noteEventsWritten();
      await until(() => cloud.sent.length > 0, 5000);
      expect(cloud.sent).toHaveLength(1);
      expect(cloud.sent[0]!.at - t0).toBeLessThan(1000);
      expect(cloud.sent[0]).toMatchObject({ item: "w1", texts: ["Hello from Echo"], conversation: "hub:echo:acct" });
    } finally {
      stop();
    }
  });
  it("nothing announced (a writer that does not know of the wake-up): the safety timer sends it within a few seconds, still not after the poll", async () => {
    const cloud = fakeCloud();
    const stop = await startCloudLink(t.pool, { sealKey: KEY, version: "t", eventSafetyMs: 600 }, () => cloud.client);
    try {
      const t0 = Date.now();
      await turnEnded("w2", "silent write");
      await until(() => cloud.sent.length > 0, 8000);
      expect(cloud.sent).toHaveLength(1);
      expect(cloud.sent[0]!.at - t0).toBeLessThan(3000);
    } finally {
      stop();
    }
  });
  it("many events written at once are sent in ORDER, once each (a round and the fast path never send the same events twice)", async () => {
    const cloud = fakeCloud({ syncMs: 200 }); // the long poll returns often: a round also pushes
    const stop = await startCloudLink(t.pool, { sealKey: KEY, version: "t" }, () => cloud.client);
    try {
      for (let i = 1; i <= 20; i++) {
        await turnEnded(`wm${String(i).padStart(2, "0")}`, `text ${i}`);
        noteEventsWritten();
        await new Promise((r) => setTimeout(r, 30));
      }
      await until(() => cloud.sent.length >= 20, 8000);
      await new Promise((r) => setTimeout(r, 800)); // anything sent twice would show now
      expect(cloud.sent.map((s) => s.item)).toEqual(Array.from({ length: 20 }, (_, i) => `wm${String(i + 1).padStart(2, "0")}`));
      expect(new Set(cloud.sent.map((s) => s.item)).size).toBe(20);
    } finally {
      stop();
    }
  });
  it("Cloud fails twice: nothing is lost, the events are tried again with a backoff, and are sent in order after it", async () => {
    const cloud = fakeCloud({ failEvents: 2 });
    const stop = await startCloudLink(t.pool, { sealKey: KEY, version: "t", eventBackoffMs: 100, eventSafetyMs: 600_000 } /* only the retry after a failure can send it */, () => cloud.client);
    try {
      await turnEnded("wf1", "first");
      await turnEnded("wf2", "second");
      noteEventsWritten();
      await until(() => cloud.sent.length >= 2, 8000);
      expect(cloud.sent.map((s) => s.item)).toEqual(["wf1", "wf2"]);
    } finally {
      stop();
    }
  });
  it("two pushes at the same moment (a round and the fast path) send each event once: they take turns", async () => {
    for (let i = 1; i <= 4; i++) await turnEnded(`wl${i}`, `t${i}`);
    const seen: string[] = [];
    const slow = { events: async (_a: string, item: string) => (await new Promise((r) => setTimeout(r, 80)), void seen.push(item)) };
    await Promise.all([pushEventsSerial(t.pool, "p1", slow as never), pushEventsSerial(t.pool, "p1", slow as never), pushEventsSerial(t.pool, "p1", slow as never)]);
    expect(seen).toEqual(["wl1", "wl2", "wl3", "wl4"]);
  });
  it("the settle time: a row that is only a moment old is NOT sent yet (a row with a lower id may still commit), and is sent a moment later", async () => {
    await turnEnded("ws1", "just written");
    const calls: string[] = [];
    const client = { events: async (_a: string, item: string) => void calls.push(item) };
    expect(await pushEvents(t.pool, "p1", client as never, { settleMs: 5000 })).toBe(0); // too fresh
    expect(calls).toEqual([]);
    expect(await pushEvents(t.pool, "p1", client as never, { settleMs: 0 })).toBe(1);
    expect(calls).toEqual(["ws1"]);
  });
});

describe("runtime-api announces the events it writes", () => {
  let srv: Server;
  let base: string;
  beforeAll(async () => {
    srv = createApi({ db: t.pool });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    srv.closeAllConnections();
    srv.close();
  });
  it("a worker's POST of events (the real route) wakes the push; a refused one does not", async () => {
    const H = { authorization: "Bearer worker-token", "content-type": "application/json" };
    const hello = await (await fetch(base + "/v1/workers/hello", { method: "POST", headers: H, body: JSON.stringify({ version: "t", slots: 2 }) })).json();
    await t.pool.query("INSERT INTO work (id, kind, pool_id, state, lease_owner, lease_until, payload) VALUES ('wj','job','p1','running',$1, now() + interval '1 minute','{}')", [hello.workerId]);
    let woke = 0;
    const on = () => woke++;
    eventsWritten.on("written", on);
    try {
      const post = (events: unknown) => fetch(base + "/v1/work/wj/events", { method: "POST", headers: { ...H, "x-worker-id": hello.workerId }, body: JSON.stringify(events) });
      expect((await post([{ seq: 1, kind: "reply", body: { op: "send", id: "1", text: "x" } }])).status).toBe(200);
      expect(woke).toBe(1);
      expect((await post({ not: "an array" })).status).toBe(400);
      expect(woke).toBe(1);
    } finally {
      eventsWritten.off("written", on);
    }
  });
});
