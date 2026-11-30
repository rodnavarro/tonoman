// A turn that ends by its time limit (TURN_TIMEOUT_MS) must not end in silence: the person gets the notice, and the trace gets the turn's own
// `error` event, as for any other failure of a turn.
import { describe, it, expect, afterEach, vi } from "vitest";
import { runTurnItem, TURN_TIMEOUT_MS, type TurnRuntime } from "./turns";
import type { WorkItem } from "./client";
import type { PostedEvent } from "./events";

afterEach(() => vi.restoreAllMocks());

const item = { id: "w1", kind: "turn", attempt: 1, lease_until: "", payload: { agent: "bot", conversation: "C1", channel: "slack", user: "U1", text: "hi", sessionKey: "k", resume: false } } as WorkItem;

/** Runs one turn whose time limit passes while it runs (and, with `cancel`, whose item is cancelled instead). */
async function runTimedOut(opts: { cancel?: boolean } = {}) {
  const limit = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockImplementation(() => limit.signal);
  const item_ac = new AbortController();
  const notices: { text: string }[] = [];
  const events: PostedEvent[] = [];
  const rt: TurnRuntime = {
    admit: async () => ({ admitted: true }),
    runTurn: async () => {
      if (opts.cancel) item_ac.abort();
      else limit.abort();
      throw new Error("The operation was aborted due to timeout");
    },
    postNotice: async (n) => void notices.push(n as { text: string }),
  };
  const result = await runTurnItem(rt, item, { signal: item_ac.signal, postEvents: async (b) => void events.push(...b) });
  return { result, notices, events };
}

describe("a turn that passes its time limit", () => {
  it("fails with a timeout, says so to the person, and puts the turn's own error event in the trace", async () => {
    const { result, notices, events } = await runTimedOut();
    expect(result.state).toBe("failed");
    expect(result.error).toMatch(/^timeout:/);
    expect(notices).toHaveLength(1);
    expect(notices[0].text).toContain("I hit an error and couldn't finish that");
    expect(notices[0].text).toContain(`${TURN_TIMEOUT_MS / 60_000} minutes`);
    const errors = events.filter((e) => e.kind === "error");
    expect(errors).toHaveLength(1);
    expect(JSON.stringify(errors[0].body)).toContain("timeout");
  });

  it("a turn that was cancelled (a new message, /stop) says nothing and has no error event, as before", async () => {
    const { result, notices, events } = await runTimedOut({ cancel: true });
    expect(result.state).toBe("cancelled");
    expect(notices).toHaveLength(0);
    expect(events.filter((e) => e.kind === "error")).toHaveLength(0);
  });

  it("a notice that cannot be posted does not change the result", async () => {
    const limit = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => limit.signal);
    const rt: TurnRuntime = { admit: async () => ({ admitted: true }), runTurn: async () => (limit.abort(), Promise.reject(new Error("t"))), postNotice: async () => { throw new Error("slack is down"); } };
    const r = await runTurnItem(rt, item, { signal: new AbortController().signal, postEvents: async () => {} });
    expect(r.state).toBe("failed");
    expect(r.error).toMatch(/^timeout:/);
  });
});
