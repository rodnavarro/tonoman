// A turn that the gateway refuses for its budget: the person is told the gateway's own plain sentence (not "I hit an error ... API Error: 402 {json}" cut at 200 characters), and so is the
// Hub's trace (docs/v2/contract.md, "Budgets").
import { describe, it, expect } from "vitest";
import { runTurnItem, type TurnRuntime } from "./turns";
import type { WorkItem } from "./client";
import type { PostedEvent } from "./events";

const SENTENCE = "This agent has used its budget for today. It can be used again at 00:00 UTC.";
const item = { id: "w1", kind: "turn", attempt: 1, lease_until: "", payload: { agent: "bot", conversation: "C1", channel: "slack", user: "U1", text: "hi", sessionKey: "k", resume: false } } as unknown as WorkItem;

async function failWith(message: string) {
  const notices: { text: string }[] = [];
  const events: PostedEvent[] = [];
  const rt: TurnRuntime = {
    admit: async () => ({ admitted: true }),
    runTurn: async () => {
      throw new Error(message);
    },
    postNotice: async (n) => void notices.push(n as unknown as { text: string }),
  };
  const r = await runTurnItem(rt, item, { signal: new AbortController().signal, postEvents: async (b) => void events.push(...b) });
  return { r, notices, events };
}
const errorEvent = (events: PostedEvent[]) => events.find((e) => e.type === "error") as unknown as { data?: { message?: string }; message?: string } | undefined;

describe("a turn refused for its budget", () => {
  it("the person gets the gateway's sentence with a warning sign, and the Hub trace gets the same sentence (as Claude Code prints it, and with the JSON body behind it)", async () => {
    for (const msg of [`API Error: 402 ${SENTENCE}`, `API Error: 402 ${JSON.stringify({ type: "error", error: { type: "budget_exceeded", message: SENTENCE } })}`]) {
      const { r, notices, events } = await failWith(msg);
      expect(r.state).toBe("failed");
      expect(notices.map((n) => n.text)).toEqual([`⚠️ ${SENTENCE}`]);
      const e = errorEvent(events);
      expect(JSON.stringify(e)).toContain(SENTENCE);
      expect(JSON.stringify(e)).not.toContain("API Error");
    }
  });
  it("any other failure is told as before", async () => {
    const { notices } = await failWith("API Error: 500 the model fell over");
    expect(notices[0].text).toBe("⚠️ I hit an error and couldn't finish that — API Error: 500 the model fell over");
  });
});
