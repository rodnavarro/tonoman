import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { makeTestDb, type TestDb } from "../db/testdb";
import { purgeOldCalls, recordCalls, whoOfWork } from "./calls";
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
