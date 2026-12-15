// The hard guards of `startSkillRun` (found on a stack: a per-person poll started the others again without end, 1,576 items in under a minute). They do not depend on the one condition that went wrong:
//   (a) a run started by a skill run has a parent, and its depth is the parent's plus one, worked out HERE from the parent's own item (never taken from the starter); a depth over 2 is refused;
//   (b) a run may carry an idempotency key (agent, skill, person, tick): the same key is never enqueued twice, also after the first run ended;
//   (c) one agent has at most 50 skill runs of one skill that are not final: the next is refused.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { makeTestDb, type TestDb } from "../db/testdb";
import { startSkillRun, SkillRunRefused, MAX_OPEN_RUNS, MAX_RUN_DEPTH } from "./skillruns";
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

let t: TestDb;
beforeAll(async () => {
  t = await makeTestDb("skillruns");
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await t.pool.query("DELETE FROM skill_run");
  await t.pool.query("DELETE FROM work");
  await t.pool.query("DELETE FROM pool");
  await t.pool.query("INSERT INTO pool (id, name) VALUES ('p1','one'), ('p2','two')");
});

const run = (extra: Record<string, unknown> = {}) => ({ agent: "g-bot", skill: "plaud-poll", body: "plaud-poll", ...extra });
const itemOf = async (workflowId: string, pool = "p1"): Promise<string> => (await t.pool.query("SELECT id FROM work WHERE pool_id = $1 AND payload->>'workflowId' = $2", [pool, workflowId])).rows[0].id as string;
const refused = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(SkillRunRefused);
    return (e as SkillRunRefused).code;
  }
  throw new Error("was not refused");
};

describe("startSkillRun", () => {
  it("makes the item, with the run as its input (flat) and the person at the top", async () => {
    expect(await startSkillRun(t.pool, { poolId: "p1", workflowId: "w1", run: run({ user: "acct-1", person: "acct-1", notify: "U1" }) })).toBe(true);
    const row = (await t.pool.query("SELECT payload FROM work WHERE pool_id = 'p1'")).rows[0].payload;
    expect(row).toMatchObject({ body: "plaud-poll", user: "acct-1", depth: 0, input: { person: "acct-1", notify: "U1" } });
  });
  it("the same workflow id while it is open is not started twice", async () => {
    expect(await startSkillRun(t.pool, { poolId: "p1", workflowId: "w1", run: run() })).toBe(true);
    expect(await startSkillRun(t.pool, { poolId: "p1", workflowId: "w1", run: run() })).toBe(false);
  });
});

describe("(a) depth", () => {
  it("the depth of a run is its parent's plus one, from the parent's item; a depth over the limit is refused with a clear code", async () => {
    expect(MAX_RUN_DEPTH).toBe(2);
    await startSkillRun(t.pool, { poolId: "p1", workflowId: "d0", run: run() });
    await startSkillRun(t.pool, { poolId: "p1", workflowId: "d1", run: run(), parent: await itemOf("d0") });
    await startSkillRun(t.pool, { poolId: "p1", workflowId: "d2", run: run(), parent: await itemOf("d1") });
    const depths = (await t.pool.query("SELECT payload->>'workflowId' AS w, (payload->>'depth')::int AS d FROM work ORDER BY w")).rows;
    expect(depths).toEqual([{ w: "d0", d: 0 }, { w: "d1", d: 1 }, { w: "d2", d: 2 }]);
    expect(await refused(startSkillRun(t.pool, { poolId: "p1", workflowId: "d3", run: run(), parent: await itemOf("d2") }))).toBe("too_deep");
    expect((await t.pool.query("SELECT count(*)::int AS n FROM work")).rows[0].n).toBe(3);
  });
  it("a depth in the run itself is not believed", async () => {
    await startSkillRun(t.pool, { poolId: "p1", workflowId: "a", run: run({ depth: 99 }) });
    expect((await t.pool.query("SELECT (payload->>'depth')::int AS d FROM work")).rows[0].d).toBe(0);
  });
  it("a parent that is not in this pool (another pool's item, or none) is refused, not taken for depth 0", async () => {
    await startSkillRun(t.pool, { poolId: "p2", workflowId: "other", run: run() });
    expect(await refused(startSkillRun(t.pool, { poolId: "p1", workflowId: "x", run: run(), parent: await itemOf("other", "p2") }))).toBe("bad_parent");
    expect(await refused(startSkillRun(t.pool, { poolId: "p1", workflowId: "y", run: run(), parent: "no-such-item" }))).toBe("bad_parent");
  });
});

describe("(b) idempotency", () => {
  it("one key, one run, also after the first run is finished (the same tick cannot enqueue the same person twice)", async () => {
    const k = { idempotencyKey: "g-bot:plaud-poll:acct-1:2026-12-01T10:00" };
    expect(await startSkillRun(t.pool, { poolId: "p1", workflowId: "w1", run: run(k) })).toBe(true);
    await t.pool.query("UPDATE work SET state = 'done' WHERE pool_id = 'p1'");
    expect(await startSkillRun(t.pool, { poolId: "p1", workflowId: "w1", run: run(k) })).toBe(false);
    expect(await startSkillRun(t.pool, { poolId: "p1", workflowId: "other-id-same-key", run: run(k) })).toBe(false);
    expect(await startSkillRun(t.pool, { poolId: "p1", workflowId: "w1", run: run({ idempotencyKey: "another tick" }) })).toBe(true);
  });
  it("the same key at the same time (two workers) makes one run", async () => {
    const k = { idempotencyKey: "same" };
    const r = await Promise.all(Array.from({ length: 6 }, (_, i) => startSkillRun(t.pool, { poolId: "p1", workflowId: "w" + i, run: run(k) })));
    expect(r.filter(Boolean)).toHaveLength(1);
  });
  it("the same key in another pool is another run", async () => {
    expect(await startSkillRun(t.pool, { poolId: "p1", workflowId: "w", run: run({ idempotencyKey: "k" }) })).toBe(true);
    expect(await startSkillRun(t.pool, { poolId: "p2", workflowId: "w", run: run({ idempotencyKey: "k" }) })).toBe(true);
  });
});

describe("(c) cap of open runs of one skill of one agent", () => {
  it("the 51st open run is refused, another agent or skill is not, a run that ends frees a place", async () => {
    expect(MAX_OPEN_RUNS).toBe(50);
    for (let i = 0; i < MAX_OPEN_RUNS; i++) expect(await startSkillRun(t.pool, { poolId: "p1", workflowId: "w" + i, run: run() })).toBe(true);
    expect(await refused(startSkillRun(t.pool, { poolId: "p1", workflowId: "w-over", run: run() }))).toBe("too_many");
    expect(await startSkillRun(t.pool, { poolId: "p1", workflowId: "o1", run: { ...run(), agent: "g-other" } })).toBe(true);
    expect(await startSkillRun(t.pool, { poolId: "p1", workflowId: "o2", run: { ...run(), skill: "meeting-recap", body: "run-skill" } })).toBe(true);
    await t.pool.query("UPDATE work SET state = 'done' WHERE payload->>'workflowId' = 'w0'");
    expect(await startSkillRun(t.pool, { poolId: "p1", workflowId: "w-after", run: run() })).toBe(true);
  });
  it("the refusal is logged once, not for every refused start", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    for (let i = 0; i < MAX_OPEN_RUNS; i++) await startSkillRun(t.pool, { poolId: "p1", workflowId: "w" + i, run: run() });
    for (let i = 0; i < 5; i++) await refused(startSkillRun(t.pool, { poolId: "p1", workflowId: "x" + i, run: run() }));
    expect(log.mock.calls.filter((c) => String(c[0]).includes("too many open runs"))).toHaveLength(1);
    log.mockRestore();
  });
});

describe("(c) under a race", () => {
  it("120 starts at the same time: at most 50 get in (the count and the insert are one step for one agent and skill)", async () => {
    const r = await Promise.all(
      Array.from({ length: 120 }, (_, i) =>
        startSkillRun(t.pool, { poolId: "p1", workflowId: "r" + i, run: run() }).then(
          (ok) => (ok ? "in" : "dup"),
          (e) => (e instanceof SkillRunRefused ? e.code : "error"),
        ),
      ),
    );
    expect(r.filter((x) => x === "in")).toHaveLength(MAX_OPEN_RUNS);
    expect(r.filter((x) => x === "too_many")).toHaveLength(120 - MAX_OPEN_RUNS);
    expect((await t.pool.query("SELECT count(*)::int AS n FROM work WHERE state = 'queued'")).rows[0].n).toBe(MAX_OPEN_RUNS);
  });
  it("another agent is not held up by that lock or that cap", async () => {
    const r = await Promise.all([...Array.from({ length: 60 }, (_, i) => startSkillRun(t.pool, { poolId: "p1", workflowId: "a" + i, run: run() }).catch(() => false)), startSkillRun(t.pool, { poolId: "p1", workflowId: "z", run: { ...run(), agent: "g-other" } })]);
    expect(r[60]).toBe(true);
  });
});

describe("the lookups have indexes (migration 0017)", () => {
  it("the idempotency key and the open-run count each have a partial index on skill runs", async () => {
    const idx = (await t.pool.query("SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'work'")).rows.map((r) => r.indexdef as string).join(" ");
    expect(idx).toMatch(/idempotencyKey/);
    expect(idx).toMatch(/'agent'.*'skill'|agent.*skill/s);
  });
});

describe("the locks of a start, with many writers at once (no deadlock, no lost start, no double)", () => {
  it("60 rounds of mixed starts at the same time (keys, no keys, two skills of one agent, two agents, the same key twice): no deadlock, each key once, each id once, the cap of each skill kept", async () => {
    let errors = 0;
    for (let round = 0; round < 60; round++) {
      await t.pool.query("DELETE FROM skill_run");
      await t.pool.query("DELETE FROM work");
      const k = (n: number) => `r${round}-k${n}`;
      const starts = [
        ...Array.from({ length: 6 }, (_, i) => startSkillRun(t.pool, { poolId: "p1", workflowId: `a${i}`, run: run({ idempotencyKey: k(i % 3) }) })), // 3 keys, each sent twice
        ...Array.from({ length: 4 }, (_, i) => startSkillRun(t.pool, { poolId: "p1", workflowId: `b${i}`, run: { ...run({ idempotencyKey: k(10 + (i % 2)) }), skill: "meeting-recap", body: "run-skill" } })),
        ...Array.from({ length: 3 }, (_, i) => startSkillRun(t.pool, { poolId: "p1", workflowId: `c${i}`, run: { ...run(), agent: "g-other" } })),
        ...Array.from({ length: 3 }, (_, i) => startSkillRun(t.pool, { poolId: "p2", workflowId: `d${i}`, run: run({ idempotencyKey: k(0) }) })), // the same key in another pool is another run
        startSkillRun(t.pool, { poolId: "p1", workflowId: "same", run: run() }),
        startSkillRun(t.pool, { poolId: "p1", workflowId: "same", run: run() }), // the same id twice
      ].map((p) => p.catch((e) => (errors++, e)));
      const r = await Promise.all(starts);
      expect(r.filter((x) => x instanceof Error)).toEqual([]);
      const rows = (await t.pool.query("SELECT pool_id, payload->>'workflowId' AS w, payload->>'idempotencyKey' AS k FROM work")).rows as { pool_id: string; w: string; k: string | null }[];
      const keys = rows.filter((x) => x.k).map((x) => `${x.pool_id}|${x.k}`);
      expect(new Set(keys).size).toBe(keys.length); // each key once in a pool
      expect(rows.filter((x) => x.w === "same")).toHaveLength(1); // the same id, once
      expect(rows.filter((x) => x.pool_id === "p1" && x.k?.endsWith("-k0"))).toHaveLength(1);
      expect(rows.filter((x) => x.pool_id === "p2")).toHaveLength(1);
    }
    expect(errors).toBe(0);
  }, 120_000);
});
