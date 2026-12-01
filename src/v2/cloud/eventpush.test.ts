// The events of a Hub chat reach Cloud as soon as they are written, NOT after the 25-second long poll (found by channels on a stack: a reply came 21-22 s after the turn ended, because `pushEvents` ran only
// after `client.sync(wait=25)` returned). A separate path wakes when runtime-api writes events, waits a short settle time (a row with a lower id may commit a moment later), and sends them in order, with a backoff
// when Cloud fails; the long poll is untouched. Real Postgres and real timing, a fake Cloud whose `sync` waits as long as the real one.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { Client } from "pg";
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
  it("a writer whose transaction stays open (2 s) loses nothing: a later row that committed is HELD until the earlier one is visible, then both are sent, in id order (found by QA: a settle timer lost it)", async () => {
    const slow = await t.pool.connect();
    try {
      await slow.query("BEGIN");
      await slow.query("INSERT INTO work (id, kind, pool_id, ref_id, state) VALUES ('wslow','turn','p1','hub:echo:acct','running') ON CONFLICT DO NOTHING");
      await slow.query("INSERT INTO run_event (work_id, seq, kind, body) VALUES ('wslow',1,'reply','{\"op\":\"send\",\"id\":\"1\",\"text\":\"slow one\"}')"); // id 1, not committed
      await turnEnded("wfast", "fast two"); // id 2, committed
      const sent: string[] = [];
      const client = { events: async (_a: string, item: string) => void sent.push(item) };
      let held = 0;
      const push = () => pushEventsSerial(t.pool, "p1", client as never, { onHeld: () => held++ });
      await push();
      await new Promise((r) => setTimeout(r, 600)); // longer than the old settle time (250 ms)
      await push();
      expect(sent).toEqual([]); // the row 2 is not sent before the row 1
      expect(held).toBeGreaterThan(0);
      await new Promise((r) => setTimeout(r, 1500)); // 2 s in all
      await push();
      expect(sent).toEqual([]);
      await slow.query("COMMIT");
      await push();
      expect(sent).toEqual(["wslow", "wfast"]); // both, in id order
      await push();
      expect(sent).toEqual(["wslow", "wfast"]); // and once
    } finally {
      await slow.query("ROLLBACK").catch(() => {});
      slow.release();
    }
  });
  it("an OLDER transaction that wrote a LATER id (it took its transaction id first, wrote its row second) is not enough to pass a newer transaction that is still open: the open one is sent when it commits (found by the 50-round test: an id cursor lost it)", async () => {
    const a = await t.pool.connect();
    const b = await t.pool.connect();
    try {
      await a.query("BEGIN");
      await a.query("INSERT INTO work (id, kind, pool_id, ref_id, state) VALUES ('wA','turn','p1','hub:echo:acct','done')"); // a: its transaction id is taken first
      await b.query("BEGIN");
      await b.query("INSERT INTO work (id, kind, pool_id, ref_id, state) VALUES ('wB','turn','p1','hub:echo:acct','running')"); // b: a newer one
      await b.query("INSERT INTO run_event (work_id, seq, kind, body) VALUES ('wB',1,'reply','{\"op\":\"send\",\"id\":\"1\",\"text\":\"b\"}')"); // the EARLIER id
      await a.query("INSERT INTO run_event (work_id, seq, kind, body) VALUES ('wA',1,'reply','{\"op\":\"send\",\"id\":\"1\",\"text\":\"a\"}')"); // the later id, the older transaction
      await a.query("COMMIT");
      const sent: string[] = [];
      const client = { events: async (_a: string, item: string) => void sent.push(item) };
      await pushEventsSerial(t.pool, "p1", client as never);
      expect(sent).toEqual(["wA"]); // a is final; b is still open
      await b.query("COMMIT");
      await pushEventsSerial(t.pool, "p1", client as never);
      expect(sent).toEqual(["wA", "wB"]); // b was not passed by the cursor
      await pushEventsSerial(t.pool, "p1", client as never);
      expect(sent).toEqual(["wA", "wB"]);
    } finally {
      await a.query("ROLLBACK").catch(() => {});
      await b.query("ROLLBACK").catch(() => {});
      a.release();
      b.release();
    }
  });
  it("rows written before migration 0019 (no transaction id) are still sent once, by the old id cursor, before the others; a failed group keeps the cursor before it and is sent again with the later ones", async () => {
    await t.pool.query("INSERT INTO work (id, kind, pool_id, ref_id, state) VALUES ('wold','turn','p1','hub:echo:acct','done')");
    await t.pool.query("INSERT INTO run_event (work_id, seq, kind, body, txid) VALUES ('wold',1,'reply','{\"op\":\"send\",\"id\":\"1\",\"text\":\"old\"}', NULL)");
    await turnEnded("wnew1", "new one");
    await turnEnded("wnew2", "new two");
    const sent: string[] = [];
    let fail = 1;
    const client = { events: async (_a: string, item: string) => { if (item === "wnew1" && fail-- > 0) throw new Error("Cloud is down"); sent.push(item); } };
    await expect(pushEventsSerial(t.pool, "p1", client as never)).rejects.toThrow(/Cloud is down/);
    expect(sent).toEqual(["wold", "wnew2"]);
    await pushEventsSerial(t.pool, "p1", client as never);
    expect(sent.filter((x) => x === "wold")).toHaveLength(1); // the legacy row once
    expect(sent.filter((x) => x === "wnew1")).toHaveLength(1); // sent after the failure
  });
  it("a page smaller than the events: the next push goes on from the last whole transaction, nothing twice, nothing lost (and one transaction with more rows than a page is taken whole)", async () => {
    for (let i = 1; i <= 7; i++) await turnEnded(`wp${i}`, `p${i}`);
    const c = await t.pool.connect();
    try {
      await c.query("BEGIN");
      await c.query("INSERT INTO work (id, kind, pool_id, ref_id, state) VALUES ('wbig','turn','p1','hub:echo:acct','done')");
      for (let s = 1; s <= 5; s++) await c.query("INSERT INTO run_event (work_id, seq, kind, body) VALUES ('wbig',$1,'reply',$2)", [s, JSON.stringify({ op: "send", id: String(s), text: `big${s}` })]);
      await c.query("COMMIT");
    } finally {
      c.release();
    }
    const sent: string[] = [];
    const client = { events: async (_a: string, item: string, evs: { seq: number }[]) => void evs.forEach((e) => sent.push(`${item}#${e.seq}`)) };
    for (let i = 0; i < 12; i++) await pushEventsSerial(t.pool, "p1", client as never, { limit: 3 });
    expect([...sent].sort()).toEqual([...Array.from({ length: 7 }, (_, i) => `wp${i + 1}#1`), ...Array.from({ length: 5 }, (_, i) => `wbig#${i + 1}`)].sort());
    expect(new Set(sent).size).toBe(sent.length);
  });
  it("a long transaction in ANOTHER database of the same server does not hold the push (only the writers of this database count)", async () => {
    const other = new Client({ connectionString: "postgres://postgres:localdev@127.0.0.1:16800/postgres" });
    await other.connect();
    try {
      await other.query("BEGIN");
      await other.query("SELECT pg_current_xact_id()"); // takes a transaction id and keeps it
      await turnEnded("wfree", "not held");
      const sent: string[] = [];
      await pushEventsSerial(t.pool, "p1", { events: async (_a: string, item: string) => void sent.push(item) } as never);
      expect(sent).toEqual(["wfree"]);
    } finally {
      await other.query("ROLLBACK").catch(() => {});
      await other.end();
    }
  });
  it("through the link: a 2 s writer is waited for (the fast path polls while rows are held), nothing is lost, the order is the id order", async () => {
    const cloud = fakeCloud();
    const stop = await startCloudLink(t.pool, { sealKey: KEY, version: "t" }, () => cloud.client);
    const slow = await t.pool.connect();
    try {
      await slow.query("BEGIN");
      await slow.query("INSERT INTO work (id, kind, pool_id, ref_id, state) VALUES ('wl-slow','turn','p1','hub:echo:acct','running')");
      await slow.query("INSERT INTO run_event (work_id, seq, kind, body) VALUES ('wl-slow',1,'reply','{\"op\":\"send\",\"id\":\"1\",\"text\":\"one\"}')");
      await turnEnded("wl-fast", "two");
      noteEventsWritten();
      await new Promise((r) => setTimeout(r, 1500));
      expect(cloud.sent).toEqual([]);
      await slow.query("COMMIT");
      noteEventsWritten();
      await until(() => cloud.sent.length >= 2, 6000);
      expect(cloud.sent.map((s) => s.item)).toEqual(["wl-slow", "wl-fast"]);
    } finally {
      await slow.query("ROLLBACK").catch(() => {});
      slow.release();
      stop();
    }
  });
  it("a transaction that is stuck for good does not stop the chat for ever: after the hold limit the held rows are sent (and the log says so); a rolled-back writer leaves nothing to wait for", async () => {
    const stuck = await t.pool.connect();
    try {
      await turnEnded("wearly", "before the stuck one"); // finished before the stuck transaction began: not "past" it
      await stuck.query("BEGIN");
      await stuck.query("INSERT INTO work (id, kind, pool_id, ref_id, state) VALUES ('wst','turn','p1','hub:echo:acct','running')");
      await stuck.query("INSERT INTO run_event (work_id, seq, kind, body) VALUES ('wst',1,'reply','{\"op\":\"send\",\"id\":\"1\",\"text\":\"never committed\"}')");
      await turnEnded("wafter", "after the stuck one");
      const sent: string[] = [];
      let early = 0;
      const client = { events: async (_a: string, item: string) => { if (item === "wearly" && early++ === 0) throw new Error("Cloud is down"); sent.push(item); } }; // wearly fails once: it is still unsent when the stuck row is let through
      const warnings: string[] = [];
      await expect(pushEvents(t.pool, "p1", client as never, { maxHoldMs: 60_000, warn: (s) => warnings.push(s) })).rejects.toThrow(/Cloud is down/);
      expect(sent).toEqual([]); // wearly failed, and the rows after the open transaction are held
      expect(warnings).toEqual([]); // waiting is not a warning
      await new Promise((r) => setTimeout(r, 500));
      await pushEvents(t.pool, "p1", client as never, { maxHoldMs: 300, warn: (s) => warnings.push(s) }); // held for longer than the limit: sent
      expect(sent).toEqual(["wearly", "wafter"]); // two rows go in this push
      expect(warnings).toHaveLength(1); // never silent: it names the transaction id that is still open
      expect(warnings[0]).toMatch(/; 1 event\(s\) sent;/); // the count is the rows sent PAST the open transaction (wafter): ONE of the two, not all rows of the push
      expect(warnings[0]).toMatch(/WARNING events pushed past an open transaction \(id \d+\)/);
      const open = (await stuck.query("SELECT pg_current_xact_id()::text AS x")).rows[0].x as string;
      expect(warnings[0]).toContain(`(id ${open})`);
      await stuck.query("ROLLBACK");
      await turnEnded("wnext", "next");
      await pushEvents(t.pool, "p1", client as never, { maxHoldMs: 60_000 });
      expect(sent).toEqual(["wearly", "wafter", "wnext"]);
    } finally {
      await stuck.query("ROLLBACK").catch(() => {});
      stuck.release();
    }
  });
  it("50 rounds of writers that commit after a random delay (0 to 40 ms) while a push runs all the time: every event is sent exactly once, in id order within each item, none is lost", async () => {
    const sent: string[] = [];
    const client = { events: async (_a: string, item: string, evs: { seq: number }[]) => void evs.forEach((e) => sent.push(`${item}#${e.seq}`)) };
    let running = true;
    const pusher = (async () => {
      while (running) {
        await pushEventsSerial(t.pool, "p1", client as never).catch((e) => console.log("PUSHERR", String(e).slice(0, 200)));
        await new Promise((r) => setTimeout(r, 5));
      }
    })();
    const expected: string[] = [];
    try {
      for (let round = 0; round < 50; round++) {
        await Promise.all(
          Array.from({ length: 4 }, async (_, k) => {
            const w = `wr${round}-${k}`;
            const c = await t.pool.connect();
            try {
              await c.query("BEGIN");
              await c.query("INSERT INTO work (id, kind, pool_id, ref_id, state) VALUES ($1,'turn','p1','hub:echo:acct','done')", [w]);
              await c.query("INSERT INTO run_event (work_id, seq, kind, body) VALUES ($1,1,'reply','{\"op\":\"send\",\"id\":\"1\",\"text\":\"x\"}')", [w]);
              await new Promise((r) => setTimeout(r, Math.floor(Math.random() * 40)));
              await c.query("COMMIT");
              expected.push(`${w}#1`);
            } finally {
              c.release();
            }
          }),
        );
      }
      await until(() => sent.length >= expected.length, 10_000);
    } finally {
      running = false;
      await pusher;
    }
    const lost = expected.filter((e) => !sent.includes(e));
    expect(lost, "lost: " + lost.slice(0, 12).join(" ") + ` of ${expected.length}, sent ${sent.length}`).toEqual([]);
    expect(sent.length).toBe(expected.length);
    expect(new Set(sent).size).toBe(sent.length); // once each
    expect([...sent].sort()).toEqual([...expected].sort()); // none lost
  }, 120_000);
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
