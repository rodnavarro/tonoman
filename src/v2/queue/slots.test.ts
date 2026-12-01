// A run of a recap (`run-skill`) waits for its own recap turn, and while it waits it holds a slot of the pool. If every slot is held by such a run, the turn it waits for can never be claimed
// (found on a stack: pool slots 2, two people, nothing ran for 10 minutes). The claim keeps one slot back: at most `slots_cap - 1` runs of that kind run at the same time, so a turn, a poll or a tick can
// always take the last slot. Real Postgres, the real claim.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { makeTestDb, type TestDb } from "../db/testdb";
import { claimWork, enqueueWork, finishWork } from "./work";
import { startSkillRun } from "./skillruns";
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

let t: TestDb;
beforeAll(async () => {
  t = await makeTestDb("slots");
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  for (const tb of ["skill_run", "work", "conversation", "worker", "agent", "pool"]) await t.pool.query(`DELETE FROM ${tb}`);
  await t.pool.query("INSERT INTO pool (id, name, slots_cap) VALUES ('p1','one',2)");
  await t.pool.query("INSERT INTO agent (id, pool_id, config) VALUES ('g','p1','{}')");
});

const recapRun = (n: number) => startSkillRun(t.pool, { poolId: "p1", workflowId: "r" + n, run: { agent: "g", skill: "meeting-recap", id: "rec-" + n, user: "U" + n } });
const tick = () => startSkillRun(t.pool, { poolId: "p1", workflowId: "t" + Math.random(), run: { agent: "g", skill: "plaud-poll", body: "plaud-poll" } });
const claim = (w = "w") => claimWork(t.pool, { poolId: "p1", workerId: w });

describe("a recap run does not take the last slot", () => {
  it("slots 2: two recap runs are queued, one is claimed, the other waits, and a turn-like item is claimed at once", async () => {
    await recapRun(1);
    await recapRun(2);
    const first = await claim();
    expect(first?.kind).toBe("skill_run");
    await enqueueWork(t.pool, { kind: "job", poolId: "p1", payload: {} }); // stands for the turn that the first run waits for
    const next = await claim();
    expect(next?.kind).toBe("job"); // not the second recap run
    expect(await claim()).toBeNull(); // both slots are held
  });
  it("a poll or a tick (short) may take the last slot; it ends, and the turn goes on", async () => {
    await recapRun(1);
    const a = await claim();
    await tick();
    const b = await claim();
    expect((b?.payload as { body?: string }).body).toBe("plaud-poll");
    await finishWork(t.pool, b!.id, "w", { state: "done" });
    await enqueueWork(t.pool, { kind: "job", poolId: "p1", payload: {} });
    expect((await claim())?.kind).toBe("job");
    expect(a).not.toBeNull();
  });
  it("N people, slots 2: every recap finishes (no deadlock), one run at a time; slots 3: two at a time", async () => {
    for (const cap of [2, 3]) {
      await t.pool.query("DELETE FROM work");
      await t.pool.query("DELETE FROM skill_run");
      await t.pool.query("UPDATE pool SET slots_cap = $1", [cap]);
      const N = 6;
      for (let i = 0; i < N; i++) expect(await recapRun(i + cap * 100)).toBe(true);
      // The driver: claim what can be claimed; a claimed recap run asks for its turn (an item) and waits until that item is done; a turn ends at once.
      const waiting = new Map<string, string>(); // recap run id -> its turn's id
      let done = 0;
      let peak = 0;
      for (let step = 0; step < 200 && done < N; step++) {
        const w = await claim("w" + step);
        if (w) {
          if (w.kind === "skill_run") waiting.set(w.id, await enqueueWork(t.pool, { kind: "job", poolId: "p1", payload: { for: w.id } }));
          else await finishWork(t.pool, w.id, "w" + step, { state: "done" });
        }
        peak = Math.max(peak, waiting.size);
        for (const [run, turn] of [...waiting]) {
          const q = await t.pool.query("SELECT state FROM work WHERE id = $1", [turn]);
          if (q.rows[0].state === "done") {
            await t.pool.query("UPDATE work SET state = 'done', lease_owner = NULL WHERE id = $1", [run]);
            waiting.delete(run);
            done++;
          }
        }
      }
      expect(done, `cap ${cap}`).toBe(N);
      expect(peak, `cap ${cap}`).toBeLessThanOrEqual(cap - 1);
    }
  });
  it("a recap run whose lease ran out does not count: its worker is gone, so it holds no slot, and the retry (or the next run) is claimed", async () => {
    await recapRun(1);
    const a = await claim("w1");
    expect(a?.kind).toBe("skill_run");
    await t.pool.query("UPDATE work SET lease_until = now() - interval '1 second' WHERE id = $1", [a!.id]);
    const again = await claim("w2");
    expect(again?.id).toBe(a!.id); // taken again at once: with the dead run counted it would be refused (1 run of that kind, 1 allowed)
    expect(again?.attempt).toBe(2);
  });
  it("another pool is not held back, and a pool with slots 1 is documented as unable to run a recap (the config says so at start)", async () => {
    await t.pool.query("INSERT INTO pool (id, name, slots_cap) VALUES ('p2','two',1)");
    await t.pool.query("INSERT INTO agent (id, pool_id, config) VALUES ('g2','p2','{}')");
    await startSkillRun(t.pool, { poolId: "p2", workflowId: "x", run: { agent: "g2", skill: "meeting-recap", id: "x" } });
    expect((await claimWork(t.pool, { poolId: "p2", workerId: "w" }))?.kind).toBe("skill_run"); // as before: the cap itself is unchanged
  });
});

describe("the claim and the reserved slot, with many claimers at once", () => {
  it("50 rounds of parallel claims on a pool of 3 slots with queued recap runs, polls and turn-like items: never more than 2 recap runs and 3 items running, no deadlock, nothing claimed twice", async () => {
    for (let round = 0; round < 50; round++) {
      await t.pool.query("DELETE FROM skill_run");
      await t.pool.query("DELETE FROM work");
      await t.pool.query("UPDATE pool SET slots_cap = 3");
      for (let i = 0; i < 6; i++) await recapRun(round * 100 + i);
      for (let i = 0; i < 4; i++) await enqueueWork(t.pool, { kind: "job", poolId: "p1", payload: { n: i } });
      for (let i = 0; i < 3; i++) await tick();
      const got = await Promise.all(Array.from({ length: 12 }, (_, i) => claimWork(t.pool, { poolId: "p1", workerId: `w${i}` }).catch((e) => e as Error)));
      expect(got.filter((x) => x instanceof Error), `round ${round}`).toEqual([]);
      const claimed = got.filter((x): x is NonNullable<typeof x> => !!x && !(x instanceof Error));
      expect(new Set(claimed.map((x) => x.id)).size).toBe(claimed.length); // nothing twice
      expect(claimed.length).toBeLessThanOrEqual(3);
      const recaps = claimed.filter((x) => x.kind === "skill_run" && (x.payload as { body?: string }).body === "run-skill");
      expect(recaps.length).toBeLessThanOrEqual(2);
      const running = (await t.pool.query("SELECT count(*)::int AS n FROM work WHERE state = 'running'")).rows[0].n as number;
      expect(running).toBe(claimed.length);
    }
  }, 120_000);
});
