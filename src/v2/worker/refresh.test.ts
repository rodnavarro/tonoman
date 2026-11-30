import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { startRosterRefresh, refreshIntervalMs, DEFAULT_REFRESH_SECONDS } from "./refresh";

// Fake timers: no test waits for real time, so a busy machine cannot make one fail, and the real 30 s default can be tested.

type Roster = { version: number; agents: { id: string; source?: string; config: Record<string, unknown> }[] };
const turnAgent = { id: "chat", config: { instructions: "", config: { channel: "slack" } } };
const cloudAgent = { id: "00000000-0000-4000-8000-000000000001", source: "cloud", config: { guid: "00000000-0000-4000-8000-000000000001", name: "nova", channel: "slack", tenant: "acme" } };
const jobAgent = { id: "jobs", config: { instructions: "x" } };
const stops: (() => void)[] = [];

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  stops.splice(0).forEach((f) => f());
  vi.useRealTimers();
});

function start(roster: () => Promise<Roster | null>, intervalMs = 40, log: (s: string) => void = () => {}) {
  const refreshed = vi.fn(async () => {});
  const asked = vi.fn(roster);
  stops.push(startRosterRefresh({ client: { roster: asked }, runtime: async () => ({ refresh: refreshed }), intervalMs, log }));
  return { refreshed, asked };
}
const flush = () => vi.advanceTimersByTimeAsync(0);

describe("startRosterRefresh", () => {
  it("a worker with a turn agent builds its runtime at start, with no message, and again each interval", async () => {
    const { refreshed } = start(async () => ({ version: 1, agents: [turnAgent] }));
    await flush();
    expect(refreshed).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(40 * 3);
    expect(refreshed).toHaveBeenCalledTimes(4);
  });

  it("a worker that only runs jobs never builds the turn runtime, though it keeps looking", async () => {
    const { refreshed, asked } = start(async () => ({ version: 1, agents: [jobAgent] }));
    await vi.advanceTimersByTimeAsync(40 * 5);
    expect(asked.mock.calls.length).toBeGreaterThanOrEqual(5);
    expect(refreshed).not.toHaveBeenCalled();
  });

  it("a roster that gains a turn agent later starts the runtime then", async () => {
    let agents = [jobAgent];
    const { refreshed } = start(async () => ({ version: 1, agents }));
    await vi.advanceTimersByTimeAsync(40 * 3);
    expect(refreshed).not.toHaveBeenCalled();
    agents = [jobAgent, turnAgent];
    await vi.advanceTimersByTimeAsync(40);
    expect(refreshed).toHaveBeenCalledTimes(1);
  });

  it("a roster that cannot be read, or a refresh that fails, is said and does not stop the timer", async () => {
    let calls = 0;
    const log = vi.fn();
    const refreshed = vi.fn(async () => {
      throw new Error("build failed");
    });
    stops.push(
      startRosterRefresh({
        client: { roster: async () => (++calls === 1 ? Promise.reject(new Error("down")) : { version: 1, agents: [turnAgent] }) },
        runtime: async () => ({ refresh: refreshed }),
        intervalMs: 30,
        log,
      }),
    );
    await vi.advanceTimersByTimeAsync(30 * 4);
    expect(refreshed.mock.calls.length).toBeGreaterThanOrEqual(3); // the first look failed, and the later ones went on
    expect(log).toHaveBeenCalledWith(expect.stringContaining("down"));
    expect(log).toHaveBeenCalledWith(expect.stringContaining("build failed"));
  });

  it("a look that is still running is not started again (a slow build is not built twice at once)", async () => {
    let release!: () => void;
    const slow = new Promise<void>((r) => (release = r));
    const refreshed = vi.fn(() => slow);
    stops.push(startRosterRefresh({ client: { roster: async () => ({ version: 1, agents: [turnAgent] }) }, runtime: async () => ({ refresh: refreshed }), intervalMs: 40, log: () => {} }));
    await vi.advanceTimersByTimeAsync(40 * 4);
    expect(refreshed).toHaveBeenCalledTimes(1);
    release();
    await vi.advanceTimersByTimeAsync(40);
    expect(refreshed.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("stops when it is stopped", async () => {
    const { asked } = start(async () => ({ version: 1, agents: [turnAgent] }));
    await flush();
    stops.splice(0).forEach((f) => f());
    const n = asked.mock.calls.length;
    await vi.advanceTimersByTimeAsync(40 * 10);
    expect(asked.mock.calls.length).toBe(n);
  });
});

describe("the real default of the refresh", () => {
  it("is 30 seconds, never faster than 5, and ROSTER_RELOAD_SECONDS changes it", () => {
    expect(DEFAULT_REFRESH_SECONDS).toBe(30);
    expect(refreshIntervalMs({})).toBe(30_000);
    expect(refreshIntervalMs({ ROSTER_RELOAD_SECONDS: "60" })).toBe(60_000);
    expect(refreshIntervalMs({ ROSTER_RELOAD_SECONDS: "1" })).toBe(5_000);
    expect(refreshIntervalMs({ ROSTER_RELOAD_SECONDS: "abc" })).toBe(5_000 * 6); // not a number: the default
    expect(refreshIntervalMs({ ROSTER_RELOAD_SECONDS: "" })).toBe(30_000);
  });

  it("with the default interval, the next look is at 30 s, not before", async () => {
    const refreshed = vi.fn(async () => {});
    stops.push(startRosterRefresh({ client: { roster: async () => ({ version: 1, agents: [turnAgent] }) }, runtime: async () => ({ refresh: refreshed }), intervalMs: refreshIntervalMs({}), log: () => {} }));
    await flush();
    expect(refreshed).toHaveBeenCalledTimes(1); // at start
    await vi.advanceTimersByTimeAsync(29_000);
    expect(refreshed).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(refreshed).toHaveBeenCalledTimes(2);
  });

  describe("a Cloud row (source cloud: its config IS the entry that Cloud serves)", () => {
    it("builds the runtime at the first look, with no message: the schedule rows of a Cloud agent are filled at start", async () => {
      const { refreshed } = start(async () => ({ version: 1, agents: [cloudAgent] }));
      await flush();
      expect(refreshed).toHaveBeenCalledTimes(1);
    });
    it("a Cloud row of a channel the worker cannot wire does not build it, as configFromRoster leaves it out", async () => {
      const { refreshed, asked } = start(async () => ({ version: 1, agents: [{ ...cloudAgent, config: { ...cloudAgent.config, channel: "webchat" } }] }));
      await vi.advanceTimersByTimeAsync(40 * 3);
      expect(asked).toHaveBeenCalled();
      expect(refreshed).not.toHaveBeenCalled();
    });
    it("a Cloud row of channel discord, or with no channel at all, does not build the runtime", async () => {
      for (const channel of ["discord", undefined]) {
        const { refreshed, asked } = start(async () => ({ version: 1, agents: [{ ...cloudAgent, config: { ...cloudAgent.config, channel } }] }));
        await vi.advanceTimersByTimeAsync(40 * 3);
        expect(asked).toHaveBeenCalled();
        expect(refreshed).not.toHaveBeenCalled();
      }
    });
  });
});
