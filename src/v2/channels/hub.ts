// The Hub chat as a connector (docs/v2/contract.md, Seam 3). Inbound Hub messages do not come here:
// Cloud queues them and runtime-api pulls them with `sync`. This is the send side. The worker calls
// `reply()` as it does for any channel, and each send, edit or final text becomes a `reply` event on
// the turn's work item (`POST /v1/work/:id/events`). runtime-api sends the events to Cloud, and Cloud
// streams them to the Hub.
import type { Connector, Envelope, Reply } from "../../core/contracts";
import { currentTurn } from "../../worker/turncontext";

/** An event without a seq: runtime-api numbers it after the trace's events. */
export interface HubEvent {
  kind: "reply";
  body: { op: "send" | "update" | "finalize"; id: string; conversation: string; text: string };
}

export interface HubOptions {
  /** Posts events to the work item. The v2 worker gives `ApiClient.events`. */
  post(workId: string, events: HubEvent[]): Promise<unknown>;
}

export class HubConnector implements Connector {
  constructor(private readonly o: HubOptions) {}

  name(): string {
    return "hub";
  }

  /** Nothing arrives here. It ends when `signal` aborts. */
  async *receive(signal: AbortSignal): AsyncIterable<Envelope> {
    if (!signal.aborted) await new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true }));
  }

  reply(conversation: string): Reply {
    const workId = currentTurn().workId;
    if (!workId) throw new Error("the Hub connector needs a v2 work item: reply() was called outside a turn");
    return new HubReply(this.o, workId, conversation);
  }
}

class HubReply implements Reply {
  private n = 0;
  constructor(private readonly o: HubOptions, private readonly workId: string, private readonly conversation: string) {}

  private post(op: HubEvent["body"]["op"], id: string, text: string): Promise<unknown> {
    return this.o.post(this.workId, [{ kind: "reply", body: { op, id, conversation: this.conversation, text } }]);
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
