// The trace of a run, as the worker sends it: neutral events (docs/v2/contract.md, `run_event`),
// numbered from 1 so that a retried post changes nothing. Text deltas are joined, so the trace holds
// a few text events, not one per token.
export type EventKind = "text" | "tool" | "done" | "error" | "usage" | "prompt" | "reply";

export interface PostedEvent {
  seq: number;
  kind: EventKind;
  body: Record<string, unknown>;
}

/** The usage of a run as the work result and the run list show it. */
export function toRunUsage(u: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; costUsd?: number }) {
  return { inputTokens: u.inputTokens, outputTokens: u.outputTokens, cacheReadTokens: u.cacheReadTokens, cacheWriteTokens: u.cacheWriteTokens, costUsd: u.costUsd ?? 0 };
}

export class EventRecorder {
  private seq = 0;
  private queue: PostedEvent[] = [];
  private pending = "";
  private timer: NodeJS.Timeout;
  private sending: Promise<void> = Promise.resolve();

  /** `post` sends one batch. `flushMs` is how often a batch is sent while the run goes on. */
  constructor(private readonly post: (batch: PostedEvent[]) => Promise<void>, flushMs = 500, private readonly log: (s: string) => void = () => {}) {
    this.timer = setInterval(() => void this.flush().catch((e) => this.log(`events: ${(e as Error).message}`)), flushMs);
    this.timer.unref();
  }

  /** Adds some text of the model's answer. */
  text(delta: string): void {
    this.pending += delta;
  }

  emit(kind: EventKind, body: Record<string, unknown>): void {
    this.joinText();
    this.queue.push({ seq: ++this.seq, kind, body });
  }

  private joinText(): void {
    if (!this.pending) return;
    this.queue.push({ seq: ++this.seq, kind: "text", body: { text: this.pending } });
    this.pending = "";
  }

  /** Sends what is waiting. A batch that fails stays in the queue, with its numbers, for the next call. */
  flush(): Promise<void> {
    this.joinText();
    this.sending = this.sending.then(async () => {
      if (!this.queue.length) return;
      const batch = this.queue.slice();
      await this.post(batch);
      this.queue.splice(0, batch.length);
    });
    // A failure must not break the chain for the next flush.
    const done = this.sending;
    this.sending = done.catch(() => {});
    return done;
  }

  /** Stops the timer and sends the rest. It never throws: a trace that did not arrive must not fail the run. */
  async close(): Promise<void> {
    clearInterval(this.timer);
    await this.flush().catch((e) => this.log(`events: ${(e as Error).message}`));
  }
}
