import { describe, it, expect, vi, afterEach } from "vitest";
import { startRosterRefresh } from "./refresh";

type Roster = { version: number; agents: { id: string; config: Record<string, unknown> }[] } | null;
const turnAgent = { id: "chat", config: { instructions: "", config: { channel: "slack" } } };
const jobAgent = { id: "jobs", config: { instructions: "x" } };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const stops: (() => void)[] = [];
afterEach(() => stops.splice(0).forEach((f) => f()));

function start(roster: () => Promise<Roster>, intervalMs = 40) {
  const refreshed = vi.fn(async () => {});
  const stop = startRosterRefresh({ client: { roster }, runtime: async () => ({ refresh: refreshed }), intervalMs, log: () => {} });
  stops.push(stop);
  return { refreshed };
}

describe("startRosterRefresh", () => {
  it("a worker with a turn agent builds its runtime at start, with no message, and again each interval", async () => {
    const { refreshed } = start(async () => ({ version: 1, agents: [turnAgent] }));
    await sleep(20);
    expect(refreshed).toHaveBeenCalledTimes(1);
    await sleep(120);
    expect(refreshed.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it("a worker that only runs jobs never builds the turn runtime", async () => {
    const { refreshed } = start(async () => ({ version: 1, agents: [jobAgent] }));
    await sleep(150);
    expect(refreshed).not.toHaveBeenCalled();
  });

  it("a roster that gains a turn agent later starts the runtime then", async () => {
    let agents = [jobAgent];
    const { refreshed } = start(async () => ({ version: 1, agents }));
    await sleep(100);
    expect(refreshed).not.toHaveBeenCalled();
    agents = [jobAgent, turnAgent];
    await sleep(120);
    expect(refreshed).toHaveBeenCalled();
  });

  it("a roster that cannot be read, or a refresh that fails, is said and does not stop the timer", async () => {
    let calls = 0;
    const log = vi.fn();
    const refreshed = vi.fn(async () => {
      throw new Error("build failed");
    });
    const stop = startRosterRefresh({
      client: { roster: async () => (++calls === 1 ? Promise.reject(new Error("down")) : { version: 1, agents: [turnAgent] }) },
      runtime: async () => ({ refresh: refreshed }),
      intervalMs: 30,
      log,
    });
    stops.push(stop);
    await sleep(150);
    expect(refreshed.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(log).toHaveBeenCalled();
  });

  it("stops when it is stopped", async () => {
    const { refreshed } = start(async () => ({ version: 1, agents: [turnAgent] }));
    await sleep(20);
    stops.splice(0).forEach((f) => f());
    const n = refreshed.mock.calls.length;
    await sleep(120);
    expect(refreshed.mock.calls.length).toBe(n);
  });
});
