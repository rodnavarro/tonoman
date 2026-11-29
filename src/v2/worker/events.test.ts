import { describe, it, expect } from "vitest";
import { EventRecorder, type PostedEvent } from "./events";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("EventRecorder", () => {
  it("numbers events from 1 and keeps their order, with text before a tool coming first", async () => {
    const got: PostedEvent[][] = [];
    const rec = new EventRecorder(async (b) => void got.push(b), 10_000);
    rec.emit("prompt", { text: "hi" });
    rec.text("a");
    rec.text("b");
    rec.emit("tool", { tool: "Read" });
    rec.text("c");
    rec.emit("done", { text: "abc" });
    await rec.close();
    const all = got.flat();
    expect(all.map((e) => [e.seq, e.kind])).toEqual([[1, "prompt"], [2, "text"], [3, "tool"], [4, "text"], [5, "done"]]);
    expect(all[1].body).toEqual({ text: "ab" });
  });

  it("sends a batch on its timer", async () => {
    const got: PostedEvent[][] = [];
    const rec = new EventRecorder(async (b) => void got.push(b), 30);
    rec.text("x");
    const end = Date.now() + 10_000; // the timer sends it; wait for that, with room for a busy machine
    while (got.flat().length < 1 && Date.now() < end) await sleep(20);
    expect(got.flat()).toHaveLength(1);
    await rec.close();
  });

  it("sends the same events again after a failed post, with the same numbers", async () => {
    const got: PostedEvent[][] = [];
    let fail = true;
    const rec = new EventRecorder(async (b) => { if (fail) throw new Error("down"); got.push(b); }, 10_000);
    rec.emit("prompt", { text: "p" });
    await rec.flush().catch(() => {});
    expect(got).toHaveLength(0);
    fail = false;
    rec.emit("done", { text: "d" });
    await rec.close();
    expect(got.flat().map((e) => e.seq)).toEqual([1, 2]);
  });

  it("close does not throw when the last post fails", async () => {
    const rec = new EventRecorder(async () => { throw new Error("down"); }, 10_000);
    rec.emit("done", {});
    await expect(rec.close()).resolves.toBeUndefined();
  });
});
