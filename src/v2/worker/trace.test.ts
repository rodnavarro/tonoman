import { describe, it, expect } from "vitest";
import type { TurnEvent } from "../../core/contracts";
import { EventRecorder, type PostedEvent } from "./events";
import { ToolTracker, traced, MAX_TRACE_CHARS } from "./trace";

function recorder() {
  const got: PostedEvent[] = [];
  const rec = new EventRecorder(async (b) => void got.push(...b), 10_000);
  return { rec, got, all: async () => (await rec.close(), got) };
}
const line = (o: unknown) => JSON.stringify(o);
const use = (id: string, name: string, input: unknown) => line({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } });
const result = (id: string, content: unknown, isError = false) => line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error: isError }] } });

async function* events(...e: TurnEvent[]): AsyncIterable<TurnEvent> {
  for (const x of e) yield x;
}
const drain = async (it: AsyncIterable<unknown>) => {
  for await (const _ of it) void _;
};

describe("ToolTracker", () => {
  it("makes one tool event for a call, with its whole input and what the tool answered", async () => {
    const r = recorder();
    const t = new ToolTracker(r.rec);
    t.feed(use("t1", "Read", { file_path: "/a/b.txt" }));
    t.feed(result("t1", [{ type: "text", text: "line one" }, { type: "text", text: "line two" }]));
    expect((await r.all()).map((e) => [e.kind, e.body])).toEqual([["tool", { tool: "Read", input: { file_path: "/a/b.txt" }, inputCut: false, output: "line one\nline two", outputCut: false, isError: false }]]);
  });

  it("keeps the order of the answers, and marks a tool that failed", async () => {
    const r = recorder();
    const t = new ToolTracker(r.rec);
    t.feed(use("a", "Bash", { command: "ls" }));
    t.feed(use("b", "Read", { file_path: "x" }));
    t.feed(result("b", "nope", true));
    t.feed(result("a", "files"));
    const e = await r.all();
    expect(e.map((x) => (x.body as { tool: string }).tool)).toEqual(["Read", "Bash"]);
    expect(e[0].body).toMatchObject({ isError: true, output: "nope" });
  });

  it("cuts a long output and says so", async () => {
    const r = recorder();
    const t = new ToolTracker(r.rec);
    t.feed(use("a", "Bash", {}));
    t.feed(result("a", "x".repeat(MAX_TRACE_CHARS + 50)));
    const b = (await r.all())[0].body as { output: string; outputCut: boolean };
    expect(b.output).toHaveLength(MAX_TRACE_CHARS);
    expect(b.outputCut).toBe(true);
  });

  it("a call with no answer is recorded at the end, with no output", async () => {
    const r = recorder();
    const t = new ToolTracker(r.rec);
    t.feed(use("a", "WebSearch", { query: "q" }));
    t.finish();
    expect((await r.all())[0].body).toMatchObject({ tool: "WebSearch", input: { query: "q" }, output: null });
  });

  it("ignores a line that is not JSON, and still says the stream is there", () => {
    const t = new ToolTracker(recorder().rec);
    expect(t.seen).toBe(false);
    t.feed("not json");
    expect(t.seen).toBe(true);
  });
});

describe("traced", () => {
  it("records the prompt, the text joined, the usage and the end, and passes every event on", async () => {
    const r = recorder();
    const state: { usage?: unknown } = {};
    const usage = { inputTokens: 5, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.01 };
    const out: TurnEvent[] = [];
    for await (const ev of traced(events({ kind: "text", text: "he" }, { kind: "text", text: "llo" }, { kind: "done", final: "hello", usage }), r.rec, new ToolTracker(r.rec), state, "the prompt", "m1")) out.push(ev);
    expect(out).toHaveLength(3);
    const e = await r.all();
    expect(e.map((x) => x.kind)).toEqual(["prompt", "text", "usage", "done"]);
    expect(e[0].body).toEqual({ text: "the prompt", model: "m1" });
    expect(e[1].body).toEqual({ text: "hello" });
    expect(state.usage).toEqual(usage);
  });

  it("for a harness with no Claude stream, the tool events come from the turn events", async () => {
    const r = recorder();
    await drain(traced(events({ kind: "tool", tool: "shell", text: "ls -la" }, { kind: "done", final: "" }), r.rec, new ToolTracker(r.rec), {}, "p"));
    expect((await r.all()).find((x) => x.kind === "tool")!.body).toEqual({ tool: "shell", input: "ls -la", output: null });
  });

  it("when the Claude stream is there, a tool turn event adds nothing (the lines made it)", async () => {
    const r = recorder();
    const t = new ToolTracker(r.rec);
    t.feed(use("a", "Read", { file_path: "f" }));
    t.feed(result("a", "ok"));
    await drain(traced(events({ kind: "tool", tool: "Read", text: "f" }, { kind: "done", final: "" }), r.rec, t, {}, "p"));
    expect((await r.all()).filter((x) => x.kind === "tool")).toHaveLength(1);
  });

  it("records an error, and a run that stops early still records its unanswered tools", async () => {
    const r = recorder();
    const t = new ToolTracker(r.rec);
    t.feed(use("a", "Bash", { command: "sleep 99" }));
    const it = traced(events({ kind: "error", err: new Error("boom") }), r.rec, t, {}, "p");
    await drain(it);
    const e = await r.all();
    expect(e.map((x) => x.kind)).toEqual(["prompt", "tool", "error"]);
    // The error of one attempt: the turn may retry. Only the turn's own failure goes to the chat (turns.ts).
    expect(e[2].body).toEqual({ message: "boom", attempt: true });
  });
});
