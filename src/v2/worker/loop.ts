// The pull loop of runtime-worker. It says hello, then runs `slots` pollers. Each poller
// long-polls for one work item, runs the handler, sends a heartbeat each second while the handler
// runs, and posts the result. A cancel or a lost lease aborts the handler's signal.
import { ApiClient, LeaseLost, type WorkItem, type WorkResult } from "./client";
import type { PostedEvent } from "./events";

export interface HandlerContext {
  /** Aborts when the item is cancelled, the lease is lost or the worker stops. */
  signal: AbortSignal;
  /** Sends trace events. Like a heartbeat, it also extends the lease and learns of a cancel. */
  postEvents(batch: PostedEvent[]): Promise<void>;
}
export type Handler = (item: WorkItem, ctx: HandlerContext) => Promise<WorkResult>;

export interface LoopOptions {
  client: ApiClient;
  slots: number;
  version: string;
  handler: Handler;
  /** Seconds of one long-poll. Default 30. */
  pollWaitSeconds?: number;
  /** Milliseconds between heartbeats. Default 1000. */
  heartbeatMs?: number;
  log?: (line: string) => void;
  /**
   * Called each time runtime-api answered the worker: a poll (a work item or "nothing yet") or a
   * heartbeat of a running item. A slot that runs a long job sends no poll, so the heartbeat keeps the
   * signal fresh. When a heartbeat fails, it is not called, and a worker that cannot reach runtime-api
   * goes stale.
   */
  onAlive?: () => void;
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((r) => {
    const t = setTimeout(r, ms);
    signal.addEventListener("abort", () => { clearTimeout(t); r(); }, { once: true });
  });

/** Waits 1 s, then 2 s, 4 s ... up to 15 s, between two tries to reach runtime-api. */
export const backoffMs = (failures: number) => Math.min(15_000, 1000 * 2 ** Math.max(0, failures - 1));

/** Says a failure at most once each 30 s, so a runtime-api that is away for an hour does not fill the log. */
function rateLimited(log: (s: string) => void, every = 30_000): (s: string) => void {
  let last = -Infinity;
  return (s) => {
    const now = Date.now();
    if (now - last >= every) {
      last = now;
      log(s);
    }
  };
}

/** Runs until `stop` aborts. A running item is aborted and gets no result: its lease runs out and another worker takes it. */
export async function runWorkerLoop(o: LoopOptions, stop: AbortSignal): Promise<void> {
  const log = o.log ?? (() => {});
  // runtime-api may not listen yet (a fresh database takes seconds to migrate), or it may restart. The worker waits and
  // tries again. It never exits for this: a crash loop is a poor way to wait. The tries of all slots share one hello.
  const waiting = rateLimited(log);
  let hello: Promise<void> | undefined;
  const sayHello = (): Promise<void> =>
    (hello ??= (async () => {
      for (let failures = 1; !stop.aborted; failures++) {
        try {
          await o.client.hello(o.version, o.slots);
          return;
        } catch (e) {
          waiting(`waiting for runtime-api (${(e as Error).message})`);
          await sleep(backoffMs(failures), stop);
        }
      }
    })().finally(() => (hello = undefined)));
  await sayHello();
  if (stop.aborted) return;
  const poller = async (n: number): Promise<void> => {
    let failed = 0;
    while (!stop.aborted) {
      let item: WorkItem | null;
      try {
        item = await o.client.poll(o.pollWaitSeconds ?? 30, stop);
      } catch (e) {
        waiting(`poll ${n} failed: ${(e as Error).message}`);
        await sleep(backoffMs(++failed), stop);
        // A runtime-api that came back may be a new one that does not know this worker. Saying hello again is cheap.
        await sayHello();
        continue;
      }
      failed = 0;
      o.onAlive?.();
      if (!item) continue;
      await runItem(o, item, stop, log);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, o.slots) }, (_, i) => poller(i)));
}

async function runItem(o: LoopOptions, item: WorkItem, stop: AbortSignal, log: (s: string) => void): Promise<void> {
  const ac = new AbortController();
  const abort = () => ac.abort();
  stop.addEventListener("abort", abort, { once: true });
  let lost = false;

  const sendHeartbeat = () => {
    o.client.heartbeat(item.id).then(
      (r) => {
        o.onAlive?.();
        if (r.cancel) abort();
      },
      (e) => {
        if (e instanceof LeaseLost) { lost = true; abort(); }
        else log(`heartbeat of ${item.id} failed: ${(e as Error).message}`);
      },
    );
  };
  // The first heartbeat goes out NOW, before the handler does anything. A new claim holds the item for a short time
  // only (CLAIM_LEASE_SECONDS), and this confirms it and makes it the full lease. A slow first setup (a turn builds its
  // agents from the roster) is then covered from the first moment, and does not depend on the timer of the next second.
  sendHeartbeat();
  const beat = setInterval(sendHeartbeat, o.heartbeatMs ?? 1000);

  let result: WorkResult;
  try {
    result = await o.handler(item, {
      signal: ac.signal,
      postEvents: async (batch) => {
        try {
          if ((await o.client.events(item.id, batch)).cancel) abort();
        } catch (e) {
          if (e instanceof LeaseLost) { lost = true; abort(); return; }
          throw e;
        }
      },
    });
  } catch (e) {
    result = ac.signal.aborted ? { state: "cancelled" } : { state: "failed", error: (e as Error).message };
  } finally {
    clearInterval(beat);
    stop.removeEventListener("abort", abort);
  }
  // The worker is stopping, or it lost the item: say nothing. Another worker runs it again.
  if (lost || stop.aborted) return;
  try {
    await o.client.result(item.id, result);
  } catch (e) {
    if (!(e instanceof LeaseLost)) log(`result of ${item.id} failed: ${(e as Error).message}`);
  }
}
