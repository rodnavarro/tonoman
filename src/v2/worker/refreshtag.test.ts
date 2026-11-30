// The real turn runtime and its refresh (runtime.ts): a poll sends the version AND the tag of the registry values it holds, and builds again only when runtime-api
// does not answer 304. Without the tag, a worker would build on every poll (the answer would never be 304 for a roster that has values), and a rotated token
// would not be seen (cloud#422).
import { describe, it, expect, vi, afterEach } from "vitest";
import { createTurnRuntime } from "./runtime";
import { rosterTag, type RosterRow } from "./rosterrow";
import type { ApiClient } from "./client";

vi.setConfig({ testTimeout: 30_000 });
afterEach(() => vi.restoreAllMocks());

const row = (id: string, botToken?: string): RosterRow => ({ id, source: "cloud", config: { guid: id, name: id, channel: "webchat" }, ...(botToken ? { resolved: { botToken, appToken: "xapp-" + botToken } } : {}) });

/** A client that answers like runtime-api: 304 (null) when the version and the tag are what it has. */
function fakeClient(state: { version: number; rows: RosterRow[] }) {
  const calls: { since?: number; tag?: string }[] = [];
  const client = {
    roster: async (since?: number, tag?: string) => {
      calls.push({ since, tag });
      if (since !== undefined && since === state.version && (tag ?? "") === rosterTag(state.rows)) return null;
      return { version: state.version, agents: state.rows };
    },
  } as unknown as ApiClient;
  return { client, calls };
}

describe("refresh of the real turn runtime", () => {
  it("builds once, then asks with the version and the tag it holds, and does NOT build again on a 304", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const state = { version: 3, rows: [row("a", "xoxb-1")] };
    const { client, calls } = fakeClient(state);
    const rt = await createTurnRuntime(client, new AbortController().signal);
    await rt.refresh!(); // the first build: a full roster, with no version
    await rt.refresh!(); // the same version and values: a 304
    await rt.refresh!();
    const tag = rosterTag(state.rows);
    expect(tag).not.toBe("");
    expect(calls[0]).toEqual({ since: undefined, tag: undefined }); // the build
    const asks = calls.slice(1).filter((c) => c.since !== undefined);
    expect(asks.length).toBeGreaterThanOrEqual(2);
    for (const a of asks) expect(a).toEqual({ since: 3, tag }); // the version AND the tag of what it holds
    expect(calls.filter((c) => c.since === undefined)).toHaveLength(1); // one build in all: a 304 does not build
  });

  it("builds again when the values changed and the version did not (a token rotated in Cloud)", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const state = { version: 3, rows: [row("a", "xoxb-1")] };
    const { client, calls } = fakeClient(state);
    const rt = await createTurnRuntime(client, new AbortController().signal);
    await rt.refresh!();
    state.rows = [row("a", "xoxb-ROTATED")];
    await rt.refresh!(); // not a 304: the tag differs
    expect(calls.filter((c) => c.since === undefined)).toHaveLength(2); // a second build
    await rt.refresh!(); // and now the new tag is held: a 304 again
    expect(calls.filter((c) => c.since === undefined)).toHaveLength(2);
    expect(calls.at(-1)).toEqual({ since: 3, tag: rosterTag(state.rows) });
  });

  it("a roster with no registry values sends no tag, and a 304 still holds", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const state = { version: 1, rows: [row("a")] };
    const { client, calls } = fakeClient(state);
    const rt = await createTurnRuntime(client, new AbortController().signal);
    await rt.refresh!();
    await rt.refresh!();
    expect(calls.slice(1).every((c) => c.since === 1 && !c.tag)).toBe(true);
    expect(calls.filter((c) => c.since === undefined)).toHaveLength(1);
  });
});
