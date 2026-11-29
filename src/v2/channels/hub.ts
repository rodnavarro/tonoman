// The Hub chat as a connector (docs/v2/contract.md, Seam 3). Inbound Hub messages do not come here:
// Cloud queues them and runtime-api pulls them with `sync`. This is the send side. The worker calls
// `reply()` as it does for any channel, and each send, edit or final text becomes a `reply` event on
// the turn's event recorder (the same one as the trace, so they share one `seq`). runtime-api sends the events to Cloud, and Cloud
// streams them to the Hub.
import type { Connector, Envelope, Reply } from "../../core/contracts";
import { currentTurn, type TurnContext } from "../../worker/turncontext";

export class HubConnector implements Connector {
  name(): string {
    return "hub";
  }

  /** Nothing arrives here. It ends when `signal` aborts. */
  async *receive(signal: AbortSignal): AsyncIterable<Envelope> {
    if (!signal.aborted) await new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true }));
  }

  reply(conversation: string): Reply {
    const events = currentTurn().events;
    if (!events) throw new Error("the Hub connector needs a v2 work item: reply() was called outside a turn");
    return new HubReply(events, conversation);
  }
}

class HubReply implements Reply {
  private n = 0;
  constructor(private readonly events: NonNullable<TurnContext["events"]>, private readonly conversation: string) {}

  /** The recorder batches and sends it, in order, with the trace's events. */
  private async post(op: "send" | "update" | "finalize", id: string, text: string): Promise<void> {
    this.events.emit("reply", { op, id, conversation: this.conversation, text });
  }
  async send(text: string): Promise<string> {
    const id = String(++this.n);
    await this.post("send", id, text);
    return id;
  }
  async update(id: string, text: string): Promise<void> {
    await this.post("update", id, text);
  }
  async finalize(id: string, text: string): Promise<void> {
    await this.post("finalize", id, text);
  }
  canEdit(): boolean {
    return true;
  }
  /** The trace already shows what the agent is doing. */
  async working(): Promise<void> {}
}
