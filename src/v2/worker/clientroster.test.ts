import { describe, it, expect, afterEach, vi } from "vitest";
import { ApiClient } from "./client";

afterEach(() => vi.restoreAllMocks());

describe("ApiClient.roster", () => {
  it("sends the version and the tag of what the worker holds, and a 304 is null", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (u: string) => (urls.push(u), { status: 304, ok: false, text: async () => "" }));
    const c = new ApiClient("http://api", "tok");
    expect(await c.roster(7, "abc123")).toBeNull();
    expect(await c.roster(7)).toBeNull();
    expect(await c.roster()).toBeNull();
    expect(urls).toEqual(["http://api/v1/roster?since=7&tag=abc123", "http://api/v1/roster?since=7", "http://api/v1/roster"]);
    vi.unstubAllGlobals();
  });
});
