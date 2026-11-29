import { describe, it, expect } from "vitest";
import { HubConnector, type HubEvent } from "./hub";
import { runInTurn, type TurnContext } from "../../worker/turncontext";

const ctx = (workId?: string): TurnContext => ({ heartbeat() {}, cancellationSignal: new AbortController().signal, cancelled: new Promise<never>(() => {}), workId });
function make() {
  const posted: { workId: string; events: HubEvent[] }[] = [];
  const hub = new HubConnector({ post: async (workId, events) => void posted.push({ workId, events }) });
  return { hub, posted };
}

describe("HubConnector", () => {
  it("is the hub channel and receives nothing itself (Cloud's sync brings the messages)", async () => {
    const { hub } = make();
    expect(hub.name()).toBe("hub");
    const ac = new AbortController();
    const seen: unknown[] = [];
    const done = (async () => { for await (const e of hub.receive(ac.signal)) seen.push(e); })();
    ac.abort();
    await done;
    expect(seen).toEqual([]);
  });

  it("posts send, update and finalize to the turn's work item as reply events", async () => {
    const { hub, posted } = make();
    await runInTurn(ctx("w1"), async () => {
      const r = hub.reply("conv1");
      expect(r.canEdit()).toBe(true);
      const id = await r.send("he");
      await r.update(id, "hello");
      await r.finalize(id, "hello there");
    });
    expect(posted.every((p) => p.workId === "w1")).toBe(true);
    const events = posted.flatMap((p) => p.events);
    expect(events.map((e) => e.kind)).toEqual(["reply", "reply", "reply"]);
    expect(events.map((e) => e.body)).toEqual([
      { op: "send", id: "1", conversation: "conv1", text: "he" },
      { op: "update", id: "1", conversation: "conv1", text: "hello" },
      { op: "finalize", id: "1", conversation: "conv1", text: "hello there" },
    ]);
  });

  it("a second message of the same reply gets the next id", async () => {
    const { hub } = make();
    await runInTurn(ctx("w1"), async () => {
      const r = hub.reply("c");
      expect(await r.send("a")).toBe("1");
      expect(await r.send("b")).toBe("2");
    });
  });

  it("refuses to reply in a turn that has no work item", async () => {
    const { hub } = make();
    await expect(runInTurn(ctx(), async () => hub.reply("c"))).rejects.toThrow(/work item/);
  });
});
