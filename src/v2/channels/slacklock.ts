// Inbound channels that keep one live connection (the Slack socket) run in ONE runtime-api instance
// at a time (docs/v2/contract.md, Seam 3). The instance that holds a Postgres advisory lock runs the
// connector's `receive()` and queues each envelope. The other instances wait and try again. When the
// holder stops or dies, Postgres frees the lock and a waiting instance takes it.
import { Client, type Pool } from "pg";
import type { Connector, Envelope } from "../../core/contracts";
import { enqueueMessage } from "../queue/conversation";
import { queueConversation } from "./keys";

export interface InboundOptions {
  poolId: string;
  agentId: string;
  /** The lock name. One name, one holder. */
  lockKey: string;
  connector: Connector;
  /** How long a waiting instance sleeps before it tries the lock again. */
  retryMs?: number;
  log?: (line: string) => void;
}

export interface InboundReceiver {
  /** True while this instance holds the lock and runs the connector. */
  holding(): boolean;
  /** Stops the connector, frees the lock and waits for the loop to end. */
  stop(): Promise<void>;
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((r) => {
    const t = setTimeout(r, ms);
    signal.addEventListener("abort", () => { clearTimeout(t); r(); }, { once: true });
  });

/** Starts the loop. It runs until `stop()`. */
export function startInboundReceiver(db: Pool, o: InboundOptions): InboundReceiver {
  const stopAll = new AbortController();
  const retryMs = o.retryMs ?? 5000;
  const log = o.log ?? (() => {});
  let holding = false;

  async function holdOnce(): Promise<void> {
    // One controller per attempt: it ends on `stop()` or when this attempt's connection breaks.
    const attempt = new AbortController();
    const onStop = () => attempt.abort();
    stopAll.signal.addEventListener("abort", onStop, { once: true });
    let c: Client | undefined;
    try {
      // The lock has its own connection, not one of the pool's: a holder keeps it as long as it holds the
      // lock, and holders must not take the connections that the API's queries need.
      c = new Client(db.options);
      c.on("error", () => attempt.abort()); // a dead connection frees the lock in Postgres. This side must stop receiving too.
      await c.connect();
      const got = (await c.query("SELECT pg_try_advisory_lock(hashtext($1)) AS ok", [o.lockKey])).rows[0].ok as boolean;
      if (!got) return;
      holding = true;
      log(`channels: holding ${o.lockKey}`);
      for await (const env of o.connector.receive(attempt.signal)) {
        // One message the queue refuses must not end the receiver: the socket would reconnect and the message be lost.
        await enqueue(env).catch((e) => log(`channels: ${o.lockKey}: ${env.conversation} not queued: ${(e as Error).message}`));
        if (attempt.signal.aborted) break;
      }
    } catch (e) {
      if (!attempt.signal.aborted) log(`channels: ${o.lockKey}: ${(e as Error).message}`);
    } finally {
      holding = false;
      stopAll.signal.removeEventListener("abort", onStop);
      // Closing the session frees the lock.
      await c?.end().catch(() => {});
    }
  }

  async function enqueue(env: Envelope): Promise<void> {
    await enqueueMessage(db, {
      conversationId: queueConversation(env.channel, o.agentId, env.conversation),
      agentId: o.agentId,
      poolId: o.poolId,
      channel: env.channel,
      userId: env.user || undefined,
      text: env.text,
      media: env.mediaPaths.length ? env.mediaPaths : undefined,
    });
  }

  const loop = (async () => {
    while (!stopAll.signal.aborted) {
      await holdOnce();
      if (!stopAll.signal.aborted) await sleep(retryMs, stopAll.signal);
    }
  })();

  return {
    holding: () => holding,
    async stop() {
      stopAll.abort();
      await loop;
    },
  };
}
