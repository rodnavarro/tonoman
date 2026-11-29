// A worker waits for runtime-api. It does not exit when runtime-api is not there yet (a fresh database takes seconds
// to migrate) or when it restarts. These tests use a fake client and fake timers, so they need no server and no wait.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { ApiClient, WorkItem } from "./client";
import { runWorkerLoop, backoffMs } from "./loop";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

/** A client whose calls fail while `down` is true, like a runtime-api that is not listening. */
function fake() {
  const s = { down: true, hellos: 0, helloTries: 0, polls: 0, item: null as WorkItem | null };
  const client = {
    workerId: null as string | null,
    hello: async () => {
      s.helloTries++;
      if (s.down) throw new Error("fetch failed");
      s.hellos++;
    },
    poll: async (_w: number, signal: AbortSignal) => {
      s.polls++;
      if (s.down) throw new Error("fetch failed");
      const it = s.item;
      s.item = null;
      if (it) return it;
      await new Promise((r) => setTimeout(r, 1000)); // an empty long poll
      return signal.aborted ? null : null;
    },
    heartbeat: async () => ({ cancel: false }),
    events: async () => ({ cancel: false }),
    result: async () => {},
  };
  return { s, client: client as unknown as ApiClient };
}

describe("backoff", () => {
  it("is 1 s, doubles, and stops at 15 s", () => {
    expect([1, 2, 3, 4, 5, 6, 20].map(backoffMs)).toEqual([1000, 2000, 4000, 8000, 15000, 15000, 15000]);
  });
});

describe("runtime-api starts after the worker", () => {
  it("the worker does not exit or throw: it tries hello again, then runs as usual", async () => {
    const { s, client } = fake();
    const log: string[] = [];
    const ac = new AbortController();
    let settled: "no" | "ok" | "error" = "no";
    const done = runWorkerLoop({ client, slots: 1, version: "t", pollWaitSeconds: 1, handler: async () => ({ state: "done" }), log: (l) => log.push(l) }, ac.signal).then(
      () => (settled = "ok"),
      () => (settled = "error"),
    );
    await vi.advanceTimersByTimeAsync(10_000);
    expect(settled).toBe("no"); // still waiting
    expect(s.helloTries).toBeGreaterThan(2);
    expect(s.polls).toBe(0); // nothing is polled before hello works
    s.down = false; // runtime-api listens now
    await vi.advanceTimersByTimeAsync(16_000);
    expect(s.hellos).toBe(1);
    expect(s.polls).toBeGreaterThan(0);
    ac.abort();
    await vi.advanceTimersByTimeAsync(2000);
    await done;
    expect(settled).toBe("ok");
  });

  it("it logs that it waits, at most once each 30 s", async () => {
    const { client } = fake();
    const log: string[] = [];
    const ac = new AbortController();
    const done = runWorkerLoop({ client, slots: 1, version: "t", handler: async () => ({ state: "done" }), log: (l) => log.push(l) }, ac.signal);
    await vi.advanceTimersByTimeAsync(65_000);
    ac.abort();
    await vi.advanceTimersByTimeAsync(20_000);
    await done;
    const waits = log.filter((l) => l.startsWith("waiting for runtime-api"));
    expect(waits[0]).toContain("fetch failed");
    expect(waits.length).toBeGreaterThanOrEqual(2);
    expect(waits.length).toBeLessThanOrEqual(3); // 65 s: at 0, 30 and 60 s
  });
});

describe("runtime-api restarts while the worker runs", () => {
  it("polls fail, the worker says hello again when it is back, and takes work again", async () => {
    const { s, client } = fake();
    s.down = false;
    const ran: string[] = [];
    const ac = new AbortController();
    const done = runWorkerLoop({ client, slots: 1, version: "t", pollWaitSeconds: 1, handler: async (i) => (ran.push(i.id), { state: "done" }), log: () => {} }, ac.signal);
    await vi.advanceTimersByTimeAsync(3000);
    expect(s.hellos).toBe(1);
    s.down = true; // runtime-api restarts
    await vi.advanceTimersByTimeAsync(20_000);
    const failedPolls = s.polls;
    expect(failedPolls).toBeGreaterThan(2);
    s.down = false;
    s.item = { id: "w1", kind: "job", attempt: 1, lease_until: "", payload: {} };
    await vi.advanceTimersByTimeAsync(20_000);
    expect(s.hellos).toBe(2); // a new hello, as the new runtime-api may not know this worker
    expect(ran).toEqual(["w1"]);
    ac.abort();
    await vi.advanceTimersByTimeAsync(2000);
    await done;
  });

  it("a heartbeat that fails does not stop the worker or the handler", async () => {
    const { s, client } = fake();
    s.down = false;
    (client as unknown as { heartbeat: () => Promise<never> }).heartbeat = async () => { throw new Error("fetch failed"); };
    s.item = { id: "w2", kind: "job", attempt: 1, lease_until: "", payload: {} };
    const ran: string[] = [];
    const ac = new AbortController();
    const done = runWorkerLoop({ client, slots: 1, version: "t", pollWaitSeconds: 1, handler: async (i) => (await new Promise((r) => setTimeout(r, 3000)), ran.push(i.id), { state: "done" }), log: () => {} }, ac.signal);
    await vi.advanceTimersByTimeAsync(5000);
    expect(ran).toEqual(["w2"]);
    ac.abort();
    await vi.advanceTimersByTimeAsync(2000);
    await done;
  });
});
