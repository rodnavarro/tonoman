// The trace of a turn (docs/v2/contract.md, "Runs and traces"). A turn posts the same events as a job,
// through the same recorder (events.ts).
//
// Two sources feed it:
//  - the events of the harness run (`TurnEvent`: text, tool, done, usage, error), for every harness;
//  - for Claude Code, the raw stream lines (`lineTap`), which hold what `TurnEvent` leaves out: the
//    whole input of a tool call and what the tool answered.
// Where the lines are there, they make the `tool` events. Where they are not, the `TurnEvent` does.
import { platformCause, type PlatformCause } from "../../worker/platformfailure";
import type { TurnEvent, TurnUsage } from "../../core/contracts";
import type { EventRecorder } from "./events";

/** The most characters of a tool's input or output kept in a trace. The rest is cut, and the event says so. */
export const MAX_TRACE_CHARS = 8_000;

const cut = (s: string): { text: string; cut: boolean } => (s.length > MAX_TRACE_CHARS ? { text: s.slice(0, MAX_TRACE_CHARS), cut: true } : { text: s, cut: false });

type Rec = Record<string, unknown>;
const asRec = (v: unknown): Rec => (v && typeof v === "object" ? (v as Rec) : {});
const asArr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** PURE: the text of a tool result, whichever shape the harness gave it. */
function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  return asArr(content)
    .map((b) => (typeof asRec(b).text === "string" ? (asRec(b).text as string) : ""))
    .filter(Boolean)
    .join("\n");
}

/** Pairs each tool call of a Claude Code stream with its answer, and records one `tool` event per call. */
export class ToolTracker {
  /** True once a line of the Claude Code stream arrived: the lines then make the tool events. */
  seen = false;
  private pending = new Map<string, { tool: string; input: unknown }>();
  /** The first tool call of this turn that failed on the platform's side (platformfailure.ts), if any. */
  platformFailure?: { cause: PlatformCause; tool: string; detail: string };
  /** MCP tool calls of this turn that ran and answered (not an error). */
  mcpAnswered = 0;
  /** True when the turn had a platform failure and NO MCP call answered: the turn could not reach its data at all (#699). One transient
   *  failure among calls that worked is not that, and the model's answer stands. */
  get platformBlocked(): boolean {
    return !!this.platformFailure && this.mcpAnswered === 0;
  }

  constructor(private readonly rec: EventRecorder) {}

  /** One stdout line of `claude -p --output-format stream-json`. */
  feed(line: string): void {
    this.seen = true;
    let o: Rec;
    try {
      o = JSON.parse(line) as Rec;
    } catch {
      return;
    }
    const content = asArr(asRec(o.message).content);
    if (o.type === "assistant") {
      for (const b of content) {
        const x = asRec(b);
        if (x.type === "tool_use" && typeof x.id === "string") this.pending.set(x.id, { tool: String(x.name ?? ""), input: x.input });
      }
    } else if (o.type === "user") {
      for (const b of content) {
        const x = asRec(b);
        if (x.type !== "tool_result" || typeof x.tool_use_id !== "string") continue;
        const call = this.pending.get(x.tool_use_id);
        this.pending.delete(x.tool_use_id);
        const out = cut(resultText(x.content));
        this.emit(call?.tool ?? "", call?.input, out.text, x.is_error === true, out.cut);
      }
    }
  }

  /** Records the calls that never got an answer (a cancel, a failure). */
  finish(): void {
    for (const { tool, input } of this.pending.values()) this.emit(tool, input, null, false, false);
    this.pending.clear();
  }

  private emit(tool: string, input: unknown, output: string | null, isError: boolean, outputCut: boolean): void {
    if (tool.startsWith("mcp__") && output !== null && !isError) this.mcpAnswered++;
    const cause = this.platformFailure ? undefined : platformCause(tool, output, isError);
    if (cause) this.platformFailure = { cause, tool, detail: (output ?? "").replace(/\s+/g, " ").slice(0, 200) };
    const i = cut(JSON.stringify(input ?? null) ?? "null");
    this.rec.emit("tool", { tool, input: i.cut ? i.text : input ?? null, inputCut: i.cut, output, outputCut, isError });
  }
}

/**
 * Wraps the events of one harness run: records them, and hands them on unchanged. The usage of the
 * turn is left in `state.usage` for the work result.
 */
export async function* traced(
  run: AsyncIterable<TurnEvent>,
  rec: EventRecorder,
  tools: ToolTracker,
  state: { usage?: TurnUsage },
  prompt: string,
  model?: string,
): AsyncIterable<TurnEvent> {
  rec.emit("prompt", { text: prompt, model: model ?? null });
  try {
    for await (const ev of run) {
      if (ev.kind === "text" && ev.text) rec.text(ev.text);
      else if (ev.kind === "tool" && !tools.seen) rec.emit("tool", { tool: ev.tool ?? "", input: ev.text ?? null, output: null });
      else if (ev.kind === "done") {
        tools.finish();
        if (ev.usage) {
          state.usage = ev.usage;
          rec.emit("usage", { ...ev.usage });
        }
        rec.emit("done", { text: ev.final ?? "", capped: ev.capped ?? false });
      } else if (ev.kind === "error") {
        tools.finish();
        // The error of ONE attempt. The turn code may repair it and run again, so it stays in the trace and is not sent to the chat
        // (link.ts). The turn's own failure is a separate `error` event (turns.ts).
        rec.emit("error", { message: ev.err?.message ?? "error", attempt: true });
      }
      yield ev;
    }
  } finally {
    tools.finish(); // a run cut short by a cancel
  }
}
