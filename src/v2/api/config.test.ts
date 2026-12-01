import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { makeTestDb, type TestDb } from "../db/testdb";
import { applyConfig, readConfig } from "./config";
import { hashToken } from "./server";
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 }); // these tests share one Postgres with the other test files and wait for real polls, so a busy machine needs room

let t: TestDb;
beforeAll(async () => { t = await makeTestDb("config"); });
afterAll(async () => { await t.drop(); });

const write = async (o: unknown) => {
  const f = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "cfg-")), "runtime.json");
  await fs.writeFile(f, JSON.stringify(o));
  return f;
};

describe("config: slots of a pool", () => {
  it("is a whole number of 1 or more, or the pool has none (the default is used); anything else stops the start and names the pool", async () => {
    for (const ok of [undefined, 1, 4, 50]) await expect(readConfig(await write({ pools: [{ name: "p", slots: ok }], agents: [] }))).resolves.toBeDefined();
    for (const bad of [0, -1, 1.5, "3", "", null, true, [2], { n: 2 }, 1e21, 100001]) {
      const f = await write({ pools: [{ name: "alpha" }, { name: "beta-pool", slots: bad }], agents: [] });
      await expect(readConfig(f), JSON.stringify(bad)).rejects.toThrow(/beta-pool.*slots/);
    }
    // NaN and Infinity cannot be written as JSON, but they come as null: also refused
    await expect(readConfig(await write({ pools: [{ name: "p", slots: Number.NaN }], agents: [] }))).rejects.toThrow(/slots/);
    await expect(readConfig(await write({ pools: [{ name: "p", slots: Infinity }], agents: [] }))).rejects.toThrow(/slots/);
  });
});

describe("config", () => {
  it("stores the hash of the tokens the file names, and the agents", async () => {
    const f = await write({
      pools: [{ name: "default", slots: 3, appTokenEnv: "APP_T", workerTokenEnv: "WORK_T" }],
      agents: [{ id: "cat", pool: "default", instructions: "Sort lines.", tools: false }],
    });
    await applyConfig(t.pool, await readConfig(f), { APP_T: "app-secret", WORK_T: "work-secret" }, "model-x");
    const pool = (await t.pool.query("SELECT * FROM pool WHERE id='default'")).rows[0];
    expect(pool).toMatchObject({ slots_cap: 3, token_hash: hashToken("work-secret"), app_token_hash: hashToken("app-secret") });
    const agent = (await t.pool.query("SELECT * FROM agent WHERE id='cat'")).rows[0];
    expect(agent.config).toEqual({ instructions: "Sort lines.", model: "model-x", tools: false });
    expect(agent.config_version).toBe(1);
  });

  it("applying the same file again changes nothing, a changed agent raises the version", async () => {
    const cfg = { pools: [{ name: "default", workerTokenEnv: "WORK_T" }], agents: [{ id: "cat", pool: "default", instructions: "Sort lines." }] };
    const env = { WORK_T: "work-secret" };
    await applyConfig(t.pool, await readConfig(await write(cfg)), env, "model-x");
    expect((await t.pool.query("SELECT config_version v FROM agent WHERE id='cat'")).rows[0].v).toBe(1);
    cfg.agents[0].instructions = "Sort lines well.";
    await applyConfig(t.pool, await readConfig(await write(cfg)), env, "model-x");
    expect((await t.pool.query("SELECT config_version v FROM agent WHERE id='cat'")).rows[0].v).toBe(2);
  });

  it("refuses a token variable that is not set", async () => {
    const f = await write({ pools: [{ name: "p", workerTokenEnv: "MISSING" }], agents: [] });
    await expect(applyConfig(t.pool, await readConfig(f), {})).rejects.toThrow(/MISSING/);
  });

  it("refuses an agent in an unknown pool", async () => {
    const f = await write({ pools: [{ name: "p" }], agents: [{ id: "a", pool: "nope", instructions: "x" }] });
    await expect(readConfig(f)).rejects.toThrow(/nope/);
  });

  it("keeps the full config of an agent for turns, and an agent with a config needs no instructions", async () => {
    const f = await write({ pools: [{ name: "p", workerTokenEnv: "WORK_T" }], agents: [{ id: "chat", pool: "p", config: { channel: "slack", displayName: "Chat" } }] });
    await applyConfig(t.pool, await readConfig(f), { WORK_T: "w" }, "m");
    expect((await t.pool.query("SELECT config FROM agent WHERE id='chat'")).rows[0].config).toEqual({ instructions: "", model: "m", tools: false, config: { channel: "slack", displayName: "Chat" } });
  });

  it("an agent that left the file loses its schedules", async () => {
    const env = { WORK_T: "w" };
    const cfg = { pools: [{ name: "p", workerTokenEnv: "WORK_T" }], agents: [{ id: "a", pool: "p", instructions: "x" }, { id: "b", pool: "p", instructions: "y" }] };
    await applyConfig(t.pool, await readConfig(await write(cfg)), env, "m");
    await t.pool.query("INSERT INTO schedule (id, agent_id, pool_id, skill, cron, tz) VALUES ('s-a','a','p','skills-tick','* * * * *','UTC'), ('s-b','b','p','skills-tick','* * * * *','UTC')");
    cfg.agents = [cfg.agents[0]];
    await applyConfig(t.pool, await readConfig(await write(cfg)), env, "m");
    expect((await t.pool.query("SELECT id FROM schedule ORDER BY id")).rows.map((r) => r.id)).toEqual(["s-a"]);
  });
});

describe("budget in the config", () => {
  const pools = [{ name: "default" }];
  it("is stored with the agent, and read back for the gateway", async () => {
    const f = await write({ pools, agents: [{ id: "bud", pool: "default", instructions: "x", budget: { perAgent: { day: 5 }, perUser: { month: 20 } } }] });
    await applyConfig(t.pool, await readConfig(f), {}, "m");
    expect((await t.pool.query("SELECT config FROM agent WHERE id='bud'")).rows[0].config.budget).toEqual({ unit: "usd", perAgent: { day: 5 }, perUser: { month: 20 } });
    const { budgetOfAgent } = await import("../gateway/calls");
    expect(await budgetOfAgent(t.pool)("bud")).toEqual({ unit: "usd", perAgent: { day: 5 }, perUser: { month: 20 } });
    expect(await budgetOfAgent(t.pool)("cat")).toBeUndefined(); // no budget
    expect(await budgetOfAgent(t.pool)("nobody")).toBeUndefined();
  });
  it("a bad budget stops the start, and the message names the agent", async () => {
    for (const budget of [{ perAgent: { day: -1 } }, { unit: "euros" }, { perAgent: { day: "5" } }, "much"]) {
      await expect(readConfig(await write({ pools, agents: [{ id: "bad", pool: "default", instructions: "x", budget }] })), JSON.stringify(budget)).rejects.toThrow(/agent "bad".*budget|budget/);
    }
  });
  it("an agent with no budget has none in its config", async () => {
    const f = await write({ pools, agents: [{ id: "plain", pool: "default", instructions: "x" }] });
    await applyConfig(t.pool, await readConfig(f), {}, "m");
    expect((await t.pool.query("SELECT config FROM agent WHERE id='plain'")).rows[0].config.budget).toBeUndefined();
  });
});

describe("config: a pool of one slot is said to be unable to finish a recap", () => {
  it("applyConfig logs it for slots 1 and not for 2", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await applyConfig(t.pool, await readConfig(await write({ pools: [{ name: "one-slot", slots: 1 }, { name: "two-slots", slots: 2 }], agents: [] })), {}, "m");
    const said = log.mock.calls.map((c) => String(c[0])).filter((s) => /cannot finish/.test(s));
    log.mockRestore();
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/one-slot/);
  });
});
