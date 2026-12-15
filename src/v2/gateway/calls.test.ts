import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { makeTestDb, type TestDb } from "../db/testdb";
import { purgeOldCalls, recordCalls, spentSince, whoOfWork } from "./calls";
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

let t: TestDb;
beforeAll(async () => { t = await makeTestDb("gwcalls"); });
afterAll(async () => { await t.drop(); });

describe("gateway_call", () => {
  it("stores the shape of a call, with the usage, and nothing else", async () => {
    await recordCalls(t.pool)({ at: new Date().toISOString(), workId: "w1", upstream: "gemma", model: "gemma", path: "/chat/completions", status: 200, bytesIn: 10, bytesOut: 20, ms: 5, usage: { total_tokens: 7 } });
    await recordCalls(t.pool)({ at: new Date().toISOString(), keyName: "reindex", upstream: "gemma", path: "/models", status: 200, bytesIn: 0, bytesOut: 3, ms: 1 });
    const rows = (await t.pool.query("SELECT * FROM gateway_call ORDER BY id")).rows;
    expect(rows[0]).toMatchObject({ work_id: "w1", key_name: null, upstream: "gemma", model: "gemma", status: 200, bytes_in: "10", bytes_out: "20", usage: { total_tokens: 7 } });
    expect(rows[1]).toMatchObject({ work_id: null, key_name: "reindex", model: null, usage: null });
    expect(Object.keys(rows[0]).sort()).toEqual(["agent_id", "at", "bytes_in", "bytes_out", "cache_read_tokens", "cache_write_tokens", "cost_usd", "id", "input_tokens", "key_name", "model", "ms", "output_tokens", "path", "price_unknown", "status", "upstream", "usage", "user_id", "work_id"]);
  });
  it("calls older than 30 days are purged", async () => {
    await recordCalls(t.pool)({ at: new Date(Date.now() - 40 * 86_400_000).toISOString(), upstream: "old", path: "/models", status: 200, bytesIn: 0, bytesOut: 0, ms: 0 });
    await purgeOldCalls(t.pool);
    expect((await t.pool.query("SELECT 1 FROM gateway_call WHERE upstream = 'old'")).rowCount).toBe(0);
    expect((await t.pool.query("SELECT 1 FROM gateway_call WHERE upstream = 'gemma'")).rowCount).toBe(2);
  });
});

describe("a model call", () => {
  it("is stored with its agent, its person and its tokens, and whoOfWork reads them from the work item", async () => {
    await t.pool.query("INSERT INTO pool (id, name) VALUES ('pw','w') ON CONFLICT DO NOTHING");
    await t.pool.query("INSERT INTO work (id, kind, pool_id, payload) VALUES ('wk1','turn','pw',$1), ('wk2','job','pw',$2), ('wk3','notice','pw','{}')", [JSON.stringify({ agent: "nova", user: "ann", text: "SECRET" }), JSON.stringify({ agent: "jobs" })]);
    const who = whoOfWork(t.pool);
    expect(await who("wk1")).toEqual({ agent: "nova", user: "ann" });
    expect(await who("wk2")).toEqual({ agent: "jobs", user: undefined });
    expect(await who("wk3")).toEqual({ agent: undefined, user: undefined });
    expect(await who("missing")).toEqual({ agent: undefined, user: undefined });
    await recordCalls(t.pool)({ at: new Date().toISOString(), workId: "wk1", agentId: "nova", userId: "ann", upstream: "bedrock", model: "m", path: "/invoke-with-response-stream", status: 200, bytesIn: 1, bytesOut: 2, ms: 3, inputTokens: 100, outputTokens: 40, cacheReadTokens: 5, cacheWriteTokens: 0 });
    expect((await t.pool.query("SELECT agent_id, user_id, input_tokens, output_tokens, cache_read_tokens FROM gateway_call WHERE upstream = 'bedrock'")).rows[0]).toEqual({ agent_id: "nova", user_id: "ann", input_tokens: "100", output_tokens: "40", cache_read_tokens: "5" });
  });
});

describe("what an agent has spent", () => {
  const row = (o: Partial<Parameters<ReturnType<typeof recordCalls>>[0]>) => recordCalls(t.pool)({ at: new Date().toISOString(), upstream: "bedrock", path: "/invoke", status: 200, bytesIn: 0, bytesOut: 0, ms: 0, ...o });
  it("sums the cost and the input plus output tokens of the agent's model calls since a time, for one person when named", async () => {
    await t.pool.query("DELETE FROM gateway_call");
    const day = new Date(Date.now() - 3600_000).toISOString();
    await row({ agentId: "sp", userId: "ann", inputTokens: 100, outputTokens: 50, costUsd: 1.5 });
    await row({ agentId: "sp", userId: "bob", inputTokens: 10, outputTokens: 5, costUsd: 0.25 });
    await row({ agentId: "sp", upstream: "anthropic", inputTokens: 1, outputTokens: 1, costUsd: 0.01 });
    await row({ agentId: "other", inputTokens: 999, outputTokens: 999, costUsd: 99 }); // another agent
    await row({ agentId: "sp", upstream: "gemma", usage: { total_tokens: 7 } }); // a model server: not counted in money
    await row({ agentId: "sp", at: new Date(Date.now() - 40 * 3600_000).toISOString(), inputTokens: 500, outputTokens: 500, costUsd: 50 }); // before the window
    await row({ agentId: "sp", inputTokens: undefined, status: 403 }); // a refused call spent nothing
    await row({ agentId: "sp", userId: "ann", inputTokens: 20, outputTokens: 10, costUsd: 0.5, priceUnknown: true }); // a model with no price: counted at the ceiling, and counted as unpriced
    await row({ agentId: "other", inputTokens: 1, outputTokens: 1, costUsd: 0.5, priceUnknown: true }); // another agent's
    const spent = spentSince(t.pool);
    const since = new Date(Date.now() - 24 * 3600_000);
    expect(await spent({ agent: "sp", since })).toEqual({ usd: 2.26, tokens: 197, unpriced: 1 });
    expect(await spent({ agent: "sp", user: "ann", since })).toEqual({ usd: 2, tokens: 180, unpriced: 1 });
    expect(await spent({ agent: "sp", user: "bob", since })).toEqual({ usd: 0.25, tokens: 15, unpriced: 0 });
    expect(await spent({ agent: "nobody", since })).toEqual({ usd: 0, tokens: 0, unpriced: 0 });
    expect(day).toBeTruthy();
  });
});
