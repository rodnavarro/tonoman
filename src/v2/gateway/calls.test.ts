import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { makeTestDb, type TestDb } from "../db/testdb";
import { purgeOldCalls, recordCalls } from "./calls";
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
    expect(Object.keys(rows[0]).sort()).toEqual(["at", "bytes_in", "bytes_out", "id", "key_name", "model", "ms", "path", "status", "upstream", "usage", "work_id"]);
  });
  it("calls older than 30 days are purged", async () => {
    await recordCalls(t.pool)({ at: new Date(Date.now() - 40 * 86_400_000).toISOString(), upstream: "old", path: "/models", status: 200, bytesIn: 0, bytesOut: 0, ms: 0 });
    await purgeOldCalls(t.pool);
    expect((await t.pool.query("SELECT 1 FROM gateway_call WHERE upstream = 'old'")).rowCount).toBe(0);
    expect((await t.pool.query("SELECT 1 FROM gateway_call WHERE upstream = 'gemma'")).rowCount).toBe(2);
  });
});
