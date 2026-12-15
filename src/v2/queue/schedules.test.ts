import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { makeTestDb, type TestDb } from "../db/testdb";
import { claimWork, finishWork, getWork } from "./work";
import { nextRun, upsertSchedule, tickSchedules, endSkillRun, replaceSchedules, ScheduleIdTaken } from "./schedules";
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 }); // these tests share one Postgres with the other test files and wait for real polls, so a busy machine needs room

let t: TestDb;
beforeAll(async () => { t = await makeTestDb("schedules"); });
afterAll(async () => { await t.drop(); });
beforeEach(async () => {
  for (const tb of ["skill_run", "schedule", "work", "agent", "pool"]) await t.pool.query(`DELETE FROM ${tb}`);
  await t.pool.query("INSERT INTO pool (id, name) VALUES ('p1','one')");
  // The tick runs only the rows of an agent that is served (it exists and is enabled), so the agents of these tests exist.
  await t.pool.query(`INSERT INTO agent (id, pool_id, config) VALUES ('bot','p1','{}'), ('other','p1','{}')`);
});

const sched = (over: Record<string, unknown> = {}) => ({ id: "s1", agentId: "bot", poolId: "p1", skill: "recap", cron: "*/5 * * * *", ...over });
const due = (id = "s1") => t.pool.query("UPDATE schedule SET next_run_at = now() - interval '1 second' WHERE id = $1", [id]);
const works = async () => (await t.pool.query("SELECT * FROM work WHERE kind = 'skill_run' ORDER BY created_at")).rows;

describe("nextRun", () => {
  it("finds the next time of a cron in UTC", () => {
    expect(nextRun("*/15 * * * *", "UTC", new Date("2026-11-29T10:07:00Z")).toISOString()).toBe("2026-11-29T10:15:00.000Z");
  });
  it("reads the time in the schedule's own time zone, across a clock change", () => {
    // 09:00 in New York is 14:00 UTC in winter and 13:00 UTC in summer.
    expect(nextRun("0 9 * * *", "America/New_York", new Date("2026-11-29T00:00:00Z")).toISOString()).toBe("2026-11-29T14:00:00.000Z");
    expect(nextRun("0 9 * * *", "America/New_York", new Date("2026-07-01T00:00:00Z")).toISOString()).toBe("2026-07-01T13:00:00.000Z");
  });
  it("refuses a cron that is not valid and a time zone that is not known", () => {
    expect(() => nextRun("every day", "UTC", new Date())).toThrow();
    expect(() => nextRun("0 9 * * *", "Mars/Base", new Date())).toThrow();
  });
});

describe("upsertSchedule", () => {
  it("sets the next run, and a cron that changes sets it again", async () => {
    await upsertSchedule(t.pool, sched());
    const a = (await t.pool.query("SELECT next_run_at, tz, enabled FROM schedule")).rows[0];
    expect(a.tz).toBe("UTC");
    expect(a.enabled).toBe(true);
    expect(a.next_run_at.getTime()).toBeGreaterThan(Date.now() - 1000);
    expect(a.next_run_at.getTime()).toBeLessThanOrEqual(Date.now() + 5 * 60_000);
    await upsertSchedule(t.pool, sched({ cron: "0 0 1 1 *" }));
    const next: Date = (await t.pool.query("SELECT next_run_at FROM schedule")).rows[0].next_run_at;
    expect([next.getUTCMonth(), next.getUTCDate(), next.getUTCHours(), next.getUTCMinutes()]).toEqual([0, 1, 0, 0]);
  });
  it("does not move the next run when nothing changed", async () => {
    await upsertSchedule(t.pool, sched());
    const before = (await t.pool.query("SELECT next_run_at FROM schedule")).rows[0].next_run_at;
    await upsertSchedule(t.pool, sched());
    expect((await t.pool.query("SELECT next_run_at FROM schedule")).rows[0].next_run_at).toEqual(before);
  });
  it("refuses a bad cron", async () => {
    await expect(upsertSchedule(t.pool, sched({ cron: "nope" }))).rejects.toThrow();
  });
});

describe("tick", () => {
  it("makes a skill_run work item for a due schedule, and moves the next run", async () => {
    await upsertSchedule(t.pool, sched());
    await due();
    expect(await tickSchedules(t.pool)).toBe(1);
    const w = (await works())[0];
    expect(w).toMatchObject({ kind: "skill_run", pool_id: "p1", state: "queued", payload: { schedule: "s1", agent: "bot", skill: "recap" } });
    const run = (await t.pool.query("SELECT * FROM skill_run")).rows[0];
    expect(run).toMatchObject({ id: w.ref_id, schedule_id: "s1", agent_id: "bot", skill: "recap", state: "queued" });
    const s = (await t.pool.query("SELECT next_run_at, last_work_id FROM schedule")).rows[0];
    expect(s.last_work_id).toBe(w.id);
    expect(s.next_run_at.getTime()).toBeGreaterThan(Date.now());
  });

  it("does nothing for a schedule that is not due, is off, or has no next run", async () => {
    await upsertSchedule(t.pool, sched());
    await upsertSchedule(t.pool, sched({ id: "off", enabled: false }));
    await due("off");
    expect(await tickSchedules(t.pool)).toBe(0);
    expect(await works()).toHaveLength(0);
  });

  it("two runtime-api instances ticking at once make one run", async () => {
    await upsertSchedule(t.pool, sched());
    await due();
    const n = await Promise.all(Array.from({ length: 6 }, () => tickSchedules(t.pool)));
    expect(n.reduce((a, b) => a + b, 0)).toBe(1);
    expect(await works()).toHaveLength(1);
  });

  it("skips a run while the last one is still open, and still moves the next run", async () => {
    await upsertSchedule(t.pool, sched());
    await due();
    await tickSchedules(t.pool);
    await due();
    expect(await tickSchedules(t.pool)).toBe(0);
    expect(await works()).toHaveLength(1);
    expect((await t.pool.query("SELECT next_run_at FROM schedule")).rows[0].next_run_at.getTime()).toBeGreaterThan(Date.now());
  });

  it("runs again once the last run has ended", async () => {
    await upsertSchedule(t.pool, sched());
    await due();
    await tickSchedules(t.pool);
    const c = (await claimWork(t.pool, { poolId: "p1", workerId: "w1" }))!;
    expect(c.kind).toBe("skill_run");
    await finishWork(t.pool, c.id, "w1", { state: "done" });
    await endSkillRun(t.pool, c.id, "done");
    await due();
    expect(await tickSchedules(t.pool)).toBe(1);
    expect(await works()).toHaveLength(2);
  });

  it("a run that was missed for a long time runs once, not once per missed time", async () => {
    await upsertSchedule(t.pool, sched());
    await t.pool.query("UPDATE schedule SET next_run_at = now() - interval '3 hours'");
    expect(await tickSchedules(t.pool)).toBe(1);
    expect(await tickSchedules(t.pool)).toBe(0);
  });

  it("a schedule with a cron that cannot be read is switched off, and the others still run", async () => {
    await upsertSchedule(t.pool, sched({ id: "good" }));
    await t.pool.query("INSERT INTO schedule (id, agent_id, pool_id, skill, cron, tz, next_run_at) VALUES ('bad','bot','p1','x','not a cron','UTC', now() - interval '1 second')");
    await due("good");
    expect(await tickSchedules(t.pool)).toBe(1);
    expect((await t.pool.query("SELECT enabled FROM schedule WHERE id='bad'")).rows[0].enabled).toBe(false);
  });
});

describe("end of a run", () => {
  it("stores how the skill run ended", async () => {
    await upsertSchedule(t.pool, sched());
    await due();
    await tickSchedules(t.pool);
    const c = (await claimWork(t.pool, { poolId: "p1", workerId: "w1" }))!;
    await finishWork(t.pool, c.id, "w1", { state: "failed", error: "harness_error: x" });
    await endSkillRun(t.pool, c.id, "failed");
    expect((await t.pool.query("SELECT state, ended_at FROM skill_run")).rows[0]).toMatchObject({ state: "failed" });
    expect((await getWork(t.pool, c.id))!.state).toBe("failed");
  });

  it("a skill run that is lost 3 times is failed too", async () => {
    await upsertSchedule(t.pool, sched());
    await due();
    await tickSchedules(t.pool);
    for (let i = 0; i < 3; i++) {
      const c = (await claimWork(t.pool, { poolId: "p1", workerId: `w${i}` }))!;
      await t.pool.query("UPDATE work SET lease_until = now() - interval '1 second' WHERE id=$1", [c.id]);
    }
    await claimWork(t.pool, { poolId: "p1", workerId: "w9" });
    expect((await t.pool.query("SELECT state FROM skill_run")).rows[0].state).toBe("failed");
  });
});

describe("the tick runs for the time it was scheduled", () => {
  it("the item carries the time of the run, so a late claim still runs for that time", async () => {
    await upsertSchedule(t.pool, sched());
    await t.pool.query("UPDATE schedule SET next_run_at = '2026-11-29T09:00:00Z'");
    await tickSchedules(t.pool, new Date("2026-11-29T09:00:07Z"));
    expect((await works())[0].payload.scheduledAt).toBe("2026-11-29T09:00:00.000Z");
  });
});

describe("rows of one agent do not run their ticks at the same time", () => {
  it("two rows of one agent and one skill, both due: one run. A third row of another agent still runs", async () => {
    await upsertSchedule(t.pool, sched({ id: "a1", skill: "skills-tick" }));
    await upsertSchedule(t.pool, sched({ id: "a2", skill: "skills-tick" }));
    await upsertSchedule(t.pool, sched({ id: "b1", skill: "skills-tick", agentId: "other" }));
    await t.pool.query("UPDATE schedule SET next_run_at = now() - interval '1 second'");
    expect(await tickSchedules(t.pool)).toBe(2);
    expect((await works()).map((w) => w.payload.agent).sort()).toEqual(["bot", "other"]);
  });

  it("while one tick of the agent is open, no other row of it makes one; both move on", async () => {
    await upsertSchedule(t.pool, sched({ id: "a1", skill: "skills-tick" }));
    await tickSchedules(t.pool); // nothing due yet
    await t.pool.query("UPDATE schedule SET next_run_at = now() - interval '1 second'");
    await tickSchedules(t.pool);
    await upsertSchedule(t.pool, sched({ id: "a2", skill: "skills-tick" }));
    await t.pool.query("UPDATE schedule SET next_run_at = now() - interval '1 second'");
    expect(await tickSchedules(t.pool)).toBe(0);
    expect(await works()).toHaveLength(1);
    expect((await t.pool.query("SELECT count(*)::int n FROM schedule WHERE next_run_at <= now()")).rows[0].n).toBe(0);
  });
});

describe("two instances ticking at once never wait for each other's lock", () => {
  it("a row whose agent is being ticked by another instance is left for the next tick, unchanged", async () => {
    await upsertSchedule(t.pool, sched({ id: "a1", skill: "skills-tick" }));
    await t.pool.query("UPDATE schedule SET next_run_at = now() - interval '1 second'");
    const before = (await t.pool.query("SELECT next_run_at FROM schedule")).rows[0].next_run_at;
    // The other instance holds the lock of this agent and skill.
    const other = await t.pool.connect();
    try {
      await other.query("BEGIN");
      await other.query("SELECT pg_advisory_xact_lock(hashtext($1))", ["bot / skills-tick"]);
      const t0 = Date.now();
      expect(await tickSchedules(t.pool)).toBe(0); // it did not wait for the lock
      expect(Date.now() - t0).toBeLessThan(2000);
      expect((await t.pool.query("SELECT next_run_at FROM schedule")).rows[0].next_run_at).toEqual(before);
    } finally {
      await other.query("ROLLBACK");
      other.release();
    }
    expect(await tickSchedules(t.pool)).toBe(1); // next tick: the row is still due, and runs
  });
});

describe("replaceSchedules", () => {
  const row = (id: string, o: Record<string, unknown> = {}) => ({ id, agentId: "bot", poolId: "p1", skill: "skills-tick", cron: "*/5 * * * *", tz: "UTC", input: { agent: "bot" }, ...o });

  it("sets the rows of an agent's group, and removes its rows of that group that are not in the plan", async () => {
    await replaceSchedules(t.pool, { poolId: "p1", agentId: "bot", group: "skills", rows: [row("skills:g1:every"), row("skills:g1:at:09:00", { cron: "0 9 * * *" })] });
    expect((await t.pool.query("SELECT id FROM schedule ORDER BY id")).rows.map((r) => r.id)).toEqual(["skills:g1:at:09:00", "skills:g1:every"]);
    await replaceSchedules(t.pool, { poolId: "p1", agentId: "bot", group: "skills", rows: [row("skills:g1:every")] });
    expect((await t.pool.query("SELECT id FROM schedule")).rows.map((r) => r.id)).toEqual(["skills:g1:every"]);
    await replaceSchedules(t.pool, { poolId: "p1", agentId: "bot", group: "skills", rows: [] });
    expect((await t.pool.query("SELECT count(*)::int n FROM schedule")).rows[0].n).toBe(0);
  });

  it("does not touch the other group, another agent, or a row that did not change", async () => {
    await replaceSchedules(t.pool, { poolId: "p1", agentId: "bot", group: "drops", rows: [row("drops:g1", { skill: "drops-poll" })] });
    await replaceSchedules(t.pool, { poolId: "p1", agentId: "other", group: "skills", rows: [row("skills:g2:every", { agentId: "other" })] });
    await replaceSchedules(t.pool, { poolId: "p1", agentId: "bot", group: "skills", rows: [row("skills:g1:every")] });
    const before = (await t.pool.query("SELECT next_run_at FROM schedule WHERE id='skills:g1:every'")).rows[0].next_run_at;
    await replaceSchedules(t.pool, { poolId: "p1", agentId: "bot", group: "skills", rows: [row("skills:g1:every")] });
    expect((await t.pool.query("SELECT next_run_at FROM schedule WHERE id='skills:g1:every'")).rows[0].next_run_at).toEqual(before);
    await replaceSchedules(t.pool, { poolId: "p1", agentId: "bot", group: "skills", rows: [] });
    expect((await t.pool.query("SELECT id FROM schedule ORDER BY id")).rows.map((r) => r.id)).toEqual(["drops:g1", "skills:g2:every"]);
  });

  it("a row that another pool or agent owns is refused with ScheduleIdTaken, upsertSchedule says false, and nothing of the call is kept", async () => {
    await t.pool.query("INSERT INTO pool (id, name) VALUES ('p3','three')");
    await replaceSchedules(t.pool, { poolId: "p1", agentId: "bot", group: "skills", rows: [row("skills:ax:every")] });
    const before = (await t.pool.query("SELECT * FROM schedule WHERE id='skills:ax:every'")).rows[0];
    expect(await upsertSchedule(t.pool, row("skills:ax:every", { poolId: "p3", agentId: "other", cron: "0 3 * * *" }))).toBe(false);
    await expect(replaceSchedules(t.pool, { poolId: "p3", agentId: "other", group: "skills", rows: [row("skills:free:every", { poolId: "p3", agentId: "other" }), row("skills:ax:every", { poolId: "p3", agentId: "other" })] })).rejects.toBeInstanceOf(ScheduleIdTaken);
    expect((await t.pool.query("SELECT * FROM schedule WHERE id='skills:ax:every'")).rows[0]).toEqual(before);
    expect((await t.pool.query("SELECT count(*)::int n FROM schedule WHERE id='skills:free:every'")).rows[0].n).toBe(0);
    expect(await upsertSchedule(t.pool, row("skills:ax:every", { cron: "*/10 * * * *" }))).toBe(true); // the owner can
  });

  it("enabled false keeps the row but it does not run", async () => {
    await replaceSchedules(t.pool, { poolId: "p1", agentId: "bot", group: "drops", rows: [row("drops:g1", { skill: "drops-poll", enabled: false })] });
    await t.pool.query("UPDATE schedule SET next_run_at = now() - interval '1 second'");
    expect(await tickSchedules(t.pool)).toBe(0);
  });

  it("refuses a bad cron, and a row of another agent or group, and changes nothing", async () => {
    await expect(replaceSchedules(t.pool, { poolId: "p1", agentId: "bot", group: "skills", rows: [row("skills:g1:every", { cron: "nope" })] })).rejects.toThrow();
    await expect(replaceSchedules(t.pool, { poolId: "p1", agentId: "bot", group: "skills", rows: [row("drops:g1")] })).rejects.toThrow(/group/);
    await expect(replaceSchedules(t.pool, { poolId: "p1", agentId: "bot", group: "skills", rows: [row("skills:g1:every", { agentId: "other" })] })).rejects.toThrow(/agent/);
    expect((await t.pool.query("SELECT count(*)::int n FROM schedule")).rows[0].n).toBe(0);
  });
});

describe("tick and a disabled agent", () => {
  const nextOf = async (id = "s1") => (await t.pool.query("SELECT next_run_at FROM schedule WHERE id = $1", [id])).rows[0].next_run_at as Date;
  const setEnabled = (id: string, on: boolean) => t.pool.query("UPDATE agent SET enabled = $2 WHERE id = $1", [id, on]);

  it("a due row of a disabled agent makes no run, and its next run moves on", async () => {
    await upsertSchedule(t.pool, sched());
    await due();
    await setEnabled("bot", false);
    expect(await tickSchedules(t.pool)).toBe(0);
    expect(await works()).toHaveLength(0);
    expect((await t.pool.query("SELECT count(*)::int n FROM skill_run")).rows[0].n).toBe(0);
    expect((await nextOf()).getTime()).toBeGreaterThan(Date.now());
    expect((await t.pool.query("SELECT last_work_id FROM schedule")).rows[0].last_work_id).toBeNull();
  });

  it("turned on again, the next run is the next slot: no burst of the slots that passed", async () => {
    await upsertSchedule(t.pool, sched());
    await due();
    await setEnabled("bot", false);
    await tickSchedules(t.pool);
    await tickSchedules(t.pool); // the row is not due any more: nothing happens
    await setEnabled("bot", true);
    expect(await tickSchedules(t.pool)).toBe(0); // nothing is due at once on re-enable
    expect(await works()).toHaveLength(0);
    await due();
    expect(await tickSchedules(t.pool)).toBe(1); // then it runs once, in its own slot
    expect(await works()).toHaveLength(1);
  });

  it("an agent that is enabled is not changed, and a disabled agent does not stop another agent's row", async () => {
    await upsertSchedule(t.pool, sched({ id: "s1", agentId: "bot" }));
    await upsertSchedule(t.pool, sched({ id: "s2", agentId: "other" }));
    await due("s1");
    await due("s2");
    await setEnabled("bot", false);
    expect(await tickSchedules(t.pool)).toBe(1);
    expect((await works())[0].payload.agent).toBe("other");
  });

  it("a row of an agent with no agent row in its pool is not run either", async () => {
    await upsertSchedule(t.pool, sched({ agentId: "ghost" }));
    await due();
    expect(await tickSchedules(t.pool)).toBe(0);
    expect((await nextOf()).getTime()).toBeGreaterThan(Date.now());
  });
});
