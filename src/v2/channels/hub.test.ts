import { describe, it, expect } from "vitest";
import { HubConnector } from "./hub";
import { runInTurn, type TurnContext } from "../../worker/turncontext";

type Emitted = { kind: string; body: Record<string, unknown> };
const ctx = (events?: Emitted[]): TurnContext => ({
  heartbeat() {},
  cancellationSignal: new AbortController().signal,
  cancelled: new Promise<never>(() => {}),
  workId: "w1",
  events: events && { emit: (kind, body) => void events.push({ kind, body }) },
});

describe("HubConnector", () => {
  it("is the hub channel and receives nothing itself (Cloud's sync brings the messages)", async () => {
    const hub = new HubConnector();
    expect(hub.name()).toBe("hub");
    const ac = new AbortController();
    const seen: unknown[] = [];
    const done = (async () => { for await (const e of hub.receive(ac.signal)) seen.push(e); })();
    ac.abort();
    await done;
    expect(seen).toEqual([]);
  });

  it("emits send, update and finalize as reply events of the turn's recorder", async () => {
    const hub = new HubConnector();
    const out: Emitted[] = [];
    await runInTurn(ctx(out), async () => {
      const r = hub.reply("conv1");
      expect(r.canEdit()).toBe(true);
      const id = await r.send("he");
      await r.update(id, "hello");
      await r.finalize(id, "hello there");
    });
    expect(out).toEqual([
      { kind: "reply", body: { op: "send", id: "1", conversation: "conv1", text: "he" } },
      { kind: "reply", body: { op: "update", id: "1", conversation: "conv1", text: "hello" } },
      { kind: "reply", body: { op: "finalize", id: "1", conversation: "conv1", text: "hello there" } },
    ]);
  });

  it("a second message of the same reply gets the next id", async () => {
    const hub = new HubConnector();
    await runInTurn(ctx([]), async () => {
      const r = hub.reply("c");
      expect(await r.send("a")).toBe("1");
      expect(await r.send("b")).toBe("2");
    });
  });

  it("refuses to reply in a turn that has no recorder", async () => {
    await expect(runInTurn(ctx(), async () => new HubConnector().reply("c"))).rejects.toThrow(/work item/);
  });
});
