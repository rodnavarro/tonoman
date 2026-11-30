// The handler of a worker runs a `vault_refresh` item and reports in the way runtime-api expects.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { startFakeVault, type FakeVault } from "./fakevault";
import { makeHandler, refreshProvider } from "./main";

let cloud: FakeVault;
beforeAll(async () => { cloud = await startFakeVault("v1"); cloud.files = { "a.md": { text: "# A\n", revision: "r1" } }; });
afterAll(async () => { await cloud.close(); });
const handler = () => makeHandler({ inference: "bedrock", apiUrl: "http://x" }, undefined, { tmpRoot: undefined });
const ctx = { signal: new AbortController().signal, postEvents: async () => {} } as never;
const item = (payload: unknown) => ({ id: "w1", kind: "vault_refresh", attempt: 1, payload }) as never;

describe("a vault_refresh item", () => {
  it("is done, and its result is the vault and what to publish", async () => {
    const r = await handler()(item({ vault: "v1", agent: "a", turnToken: "tt1.a.b", cloudApiUrl: cloud.url }), ctx);
    expect(r.state).toBe("done");
    expect((r as { result: { vault: string; publish: { state: string } } }).result).toMatchObject({ vault: "v1", publish: { state: "fresh" } });
  });
  it("fails in plain words, with no token, when the vault cannot be reached", async () => {
    const r = await handler()(item({ vault: "other", agent: "a", turnToken: "tt1.secret.part", cloudApiUrl: cloud.url }), ctx);
    expect(r.state).toBe("failed");
    expect(JSON.stringify(r)).not.toContain("tt1.secret.part");
    expect((r as { error: string }).error).toMatch(/^harness_error: /);
  });
  it("the local model is the one of TONOMAN_BRAIN_REFRESH_URL, or none", () => {
    expect(refreshProvider({})).toBeUndefined();
    expect(refreshProvider({ TONOMAN_BRAIN_REFRESH_URL: "http://gpu:11434/v1/" })).toMatchObject({ url: "http://gpu:11434/v1", model: "gemma4:e4b-it-qat" });
  });
});
