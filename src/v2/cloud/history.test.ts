// The history of a Hub chat (docs/v2/contract.md, "The chat history"): Cloud keeps no message text, so when the page loads it asks (`history_request`) and the runtime answers ONCE from its own database:
// the person's texts (`message`) and the agent's replies (`run_event` of the conversation's turns). Real Postgres. Nothing here is logged or stored by the answer.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { makeTestDb, type TestDb } from "../db/testdb";
import { historyOf, HISTORY_MAX_TURNS, HISTORY_MAX_TEXT, HISTORY_MAX_BYTES } from "./history";
import { applyItem } from "./link";
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

let t: TestDb;
beforeAll(async () => {
  t = await makeTestDb("history");
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  for (const tb of ["run_event", "message", "turn", "work", "conversation", "agent", "pool"]) await t.pool.query(`DELETE FROM ${tb}`);
  await t.pool.query("INSERT INTO pool (id, name) VALUES ('p1','one'), ('p2','two')");
  await t.pool.query("INSERT INTO agent (id, pool_id, config) VALUES ('echo','p1','{}'), ('other','p1','{}'), ('far','p2','{}')");
});

let clock = Date.parse("2026-12-01T10:00:00Z");
const at = () => new Date((clock += 1000));
const conv = (id: string, agent = "echo", pool = "p1") => t.pool.query("INSERT INTO conversation (id, agent_id, pool_id, channel) VALUES ($1,$2,$3,'hub') ON CONFLICT DO NOTHING", [id, agent, pool]);
/** One exchange: the person's text, the turn, and the agent's reply events (each [id, op, text]). */
async function turn(c: string, n: number, user: string, replies: [string, string, string][], o: { state?: string; error?: unknown; pool?: string; fromSystem?: boolean; userId?: string } = {}) {
  const w = `${c}-w${n}`;
  await t.pool.query("INSERT INTO message (id, conversation_id, user_id, text, from_system, received_at, turn_id) VALUES ($1,$2,$3,$4,$5,$6,$7)", [`${c}-m${n}`, c, o.userId ?? "acct-1", user, o.fromSystem ?? false, at(), w]);
  await t.pool.query("INSERT INTO work (id, kind, pool_id, ref_id, state) VALUES ($1,'turn',$2,$3,$4)", [w, o.pool ?? "p1", c, o.state ?? "done"]);
  let seq = 0;
  for (const [id, op, text] of replies) await t.pool.query("INSERT INTO run_event (work_id, seq, at, kind, body) VALUES ($1,$2,$3,'reply',$4)", [w, ++seq, at(), JSON.stringify({ op, id, conversation: c, text })]);
  if (o.error) await t.pool.query("INSERT INTO run_event (work_id, seq, at, kind, body) VALUES ($1,$2,$3,'error',$4)", [w, ++seq, at(), JSON.stringify(o.error)]);
  return w;
}
const ask = (c: string, over: Record<string, unknown> = {}) => historyOf(t.pool, "p1", { agent: "echo", conversation: c, ...over } as never);

describe("historyOf", () => {
  it("the exchanges of a conversation, oldest first: the person's text, then the agent's reply, each with its turn (for the dedupe with the live stream)", async () => {
    await conv("hub:echo:acct-1");
    const w1 = await turn("hub:echo:acct-1", 1, "Say something to Echo", [["1", "send", "Hel"], ["1", "update", "Hello"], ["1", "finalize", "Hello there"]]);
    const w2 = await turn("hub:echo:acct-1", 2, "And again?", [["1", "send", "Again."]]);
    const r = await ask("hub:echo:acct-1");
    expect(r.notFound).toBeUndefined();
    expect(r.messages.map((m) => [m.role, m.text, m.turn])).toEqual([["user", "Say something to Echo", w1], ["agent", "Hello there", w1], ["user", "And again?", w2], ["agent", "Again.", w2]]);
    expect(r.messages.every((m) => !Number.isNaN(Date.parse(m.at)))).toBe(true);
    const times = r.messages.map((m) => Date.parse(m.at));
    expect(times).toEqual([...times].sort((a, b) => a - b));
  });
  it("an agent text carries the REPLY id of its final reply (the id of the live reply events), and the turn: the same reply id in two turns is told apart by the turn", async () => {
    await conv("c");
    const w1 = await turn("c", 1, "q1", [["1", "send", "a"], ["1", "finalize", "a final"], ["2", "send", "b"]]);
    const w2 = await turn("c", 2, "q2", [["1", "send", "c"]]);
    const agent = (await ask("c")).messages.filter((m) => m.role === "agent");
    expect(agent.map((m) => [m.id, m.turn, m.text])).toEqual([["1", w1, "a final"], ["2", w1, "b"], ["1", w2, "c"]]);
  });
  it("a reply is its LAST text (update and finalize replace the text; they are not new messages), and two reply ids of one turn are two messages in order", async () => {
    await conv("c");
    await turn("c", 1, "q", [["1", "send", "first"], ["2", "send", "second"], ["1", "finalize", "first, final"], ["2", "update", "second, longer"]]);
    expect((await ask("c")).messages.filter((m) => m.role === "agent").map((m) => m.text)).toEqual(["first, final", "second, longer"]);
  });
  it("a conversation with no turn is an empty list (not 'not found'); one that does not exist, is of another agent, or of another pool is notFound with nothing in it", async () => {
    await conv("empty");
    expect(await ask("empty")).toEqual({ messages: [] });
    expect(await ask("nope")).toEqual({ messages: [], notFound: true });
    await conv("c-other-agent", "other");
    await turn("c-other-agent", 1, "private", [["1", "send", "secret answer"]]);
    expect(await ask("c-other-agent")).toEqual({ messages: [], notFound: true }); // asked for echo's, the conversation is other's
    await conv("c-far", "far", "p2");
    await turn("c-far", 1, "p2 text", [["1", "send", "p2 answer"]], { pool: "p2" });
    expect(await historyOf(t.pool, "p1", { agent: "far", conversation: "c-far" })).toEqual({ messages: [], notFound: true });
    expect(JSON.stringify(await historyOf(t.pool, "p1", { agent: "echo", conversation: "c-far" }))).not.toContain("p2");
  });
  it("two conversations of the same agent are never mixed", async () => {
    await conv("hub:echo:ana");
    await conv("hub:echo:ben");
    await turn("hub:echo:ana", 1, "ana asks", [["1", "send", "answer to ana"]], { userId: "ana" });
    await turn("hub:echo:ben", 1, "ben asks", [["1", "send", "answer to ben"]], { userId: "ben" });
    const a = JSON.stringify(await ask("hub:echo:ana"));
    expect(a).toContain("answer to ana");
    expect(a).not.toMatch(/ben/);
    const b = JSON.stringify(await ask("hub:echo:ben"));
    expect(b).toContain("answer to ben");
    expect(b).not.toMatch(/ana/);
  });
  it("a failed turn shows the notice it posted (a reply); a turn that failed with no notice shows its error as the same 'I hit an error' sentence; the error of one attempt is not shown", async () => {
    await conv("c");
    await turn("c", 1, "budget?", [["1", "send", "This agent has used its budget for today. It can be used again at 00:00 UTC."]], { state: "failed", error: { message: "402 budget_exceeded" } });
    await turn("c", 2, "second", [], { state: "failed", error: { message: "gateway said no" } });
    await turn("c", 3, "third", [["1", "send", "all good"]], { error: { message: "one attempt", attempt: true } });
    const r = (await ask("c")).messages.filter((m) => m.role === "agent").map((m) => m.text);
    expect(r).toEqual(["This agent has used its budget for today. It can be used again at 00:00 UTC.", "⚠️ I hit an error and couldn't finish that — gateway said no", "all good"]);
  });
  it("a turn whose only error is one attempt's (it was tried again and nothing was posted) shows nothing of that error", async () => {
    await conv("c");
    await turn("c", 1, "q", [], { error: { message: "attempt one failed", attempt: true } });
    expect((await ask("c")).messages.map((m) => m.text)).toEqual(["q"]);
  });
  it("a text that no turn has taken yet (pending) is only the person's own in THIS conversation, never another conversation's", async () => {
    await conv("mine");
    await conv("theirs");
    await t.pool.query("INSERT INTO message (id, conversation_id, user_id, text, received_at) VALUES ('p-mine','mine','a','my pending',$1), ('p-theirs','theirs','b','their pending',$1)", [at()]);
    expect((await ask("mine")).messages.map((m) => m.text)).toEqual(["my pending"]);
  });
  it("the error shown for a failed turn that posted no notice is cut at 200 characters of the reason (what the chat showed), never the whole of it", async () => {
    await conv("c");
    await turn("c", 1, "q", [], { state: "failed", error: { message: "R".repeat(500) } });
    const text = (await ask("c")).messages.find((m) => m.role === "agent")!.text;
    expect(text).toBe("⚠️ I hit an error and couldn't finish that — " + "R".repeat(200));
  });
  it("what the system wrote (from_system: a skill's steer) is not the person's text and is left out; the person's text that no turn has answered yet is there", async () => {
    await conv("c");
    await turn("c", 1, "recap this recording", [["1", "send", "Here is the recap"]], { fromSystem: true });
    await t.pool.query("INSERT INTO message (id, conversation_id, user_id, text, received_at) VALUES ('pending','c','acct-1','not yet answered',$1)", [at()]);
    const r = (await ask("c")).messages;
    expect(r.map((m) => m.text)).toEqual(["Here is the recap", "not yet answered"]);
    expect(r[1]).toMatchObject({ role: "user", turn: null });
  });
  it("the cap: at most `limit` turns (the newest), never more than 50; the oldest are dropped, the order stays", async () => {
    expect(HISTORY_MAX_TURNS).toBe(50);
    await conv("c");
    for (let i = 1; i <= 60; i++) await turn("c", i, `q${i}`, [["1", "send", `a${i}`]]);
    const all = (await ask("c")).messages;
    expect(all).toHaveLength(100);
    expect(all[0]!.text).toBe("q11");
    expect(all.at(-1)!.text).toBe("a60");
    const five = (await ask("c", { limit: 5 })).messages;
    expect(five.map((m) => m.text)).toEqual(["q56", "a56", "q57", "a57", "q58", "a58", "q59", "a59", "q60", "a60"]);
    expect((await ask("c", { limit: 9999 })).messages).toHaveLength(100);
    expect((await ask("c", { limit: -3 })).messages).toHaveLength(100); // not a sane limit: the default
    expect((await ask("c", { limit: "x" })).messages).toHaveLength(100);
  });
  it("the size: each text is cut at 20,000 characters, and the answer is at most 64 KB: the OLDEST are dropped first, the newest is whole", async () => {
    expect(HISTORY_MAX_TEXT).toBe(20_000);
    expect(HISTORY_MAX_BYTES).toBe(64 * 1024);
    await conv("c");
    await turn("c", 1, "x".repeat(50_000), [["1", "send", "y".repeat(50_000)]]);
    const one = (await ask("c")).messages;
    expect(one.map((m) => m.text.length)).toEqual([20_000, 20_000]);
    for (let i = 2; i <= 6; i++) await turn("c", i, `q${i}-` + "u".repeat(15_000), [["1", "send", `a${i}-` + "v".repeat(15_000)]]);
    const r = (await ask("c")).messages;
    expect(Buffer.byteLength(JSON.stringify(r))).toBeLessThanOrEqual(64 * 1024 + 2048);
    expect(r.reduce((n, m) => n + Buffer.byteLength(m.text), 0)).toBeLessThanOrEqual(64 * 1024);
    expect(r.at(-1)!.text.startsWith("a6-")).toBe(true); // the newest is there
    expect(r[0]!.text.startsWith("x")).toBe(false); // the oldest was dropped
  });
  it("the notice of a switched-off agent (a notice the runtime wrote itself, named by its conversation) is in the history", async () => {
    await conv("hub:echo:acct-1");
    await t.pool.query("INSERT INTO work (id, kind, pool_id, state, payload) VALUES ('n1','notice','p1','done',$1)", [JSON.stringify({ agent: "echo", conversation: "hub:echo:acct-1", channel: "hub", notice: "disabled" })]);
    await t.pool.query("INSERT INTO run_event (work_id, seq, at, kind, body) VALUES ('n1', 1, $1, 'reply', $2)", [at(), JSON.stringify({ op: "send", id: "1", conversation: "hub:echo:acct-1", text: "This agent is switched off." })]);
    expect((await ask("hub:echo:acct-1")).messages.map((m) => [m.role, m.text])).toEqual([["agent", "This agent is switched off."]]);
  });
});

describe("the item `history_request`", () => {
  const item = (payload: Record<string, unknown>) => ({ id: "i1", kind: "history_request" as never, agentId: "echo", payload, createdAt: "" });
  const trace = async () => {
    throw new Error("not a trace");
  };
  it("is answered once with the history (the request id is Cloud's), and acknowledged", async () => {
    await conv("hub:echo:acct-1");
    await turn("hub:echo:acct-1", 1, "hi", [["1", "send", "hello"]]);
    const answers: [string, unknown][] = [];
    const done = await applyItem(t.pool, "p1", item({ requestId: "req-1", agent: "echo", conversation: "hub:echo:acct-1" }), trace, async (id, body) => void answers.push([id, body]));
    expect(done).toBe(true);
    expect(answers).toHaveLength(1);
    expect(answers[0]![0]).toBe("req-1");
    expect((answers[0]![1] as { messages: { text: string }[] }).messages.map((m) => m.text)).toEqual(["hi", "hello"]);
  });
  it("the agent is the item's own: a payload that names ANOTHER agent is refused (nothing read, nothing answered, nothing of the chat logged), one that repeats it is fine, and an item with no agent is dropped", async () => {
    await conv("hub:echo:acct-1");
    await turn("hub:echo:acct-1", 1, "private question", [["1", "send", "private answer"]]);
    const answers: [string, unknown][] = [];
    const ans = async (id: string, b: unknown) => void answers.push([id, b]);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await applyItem(t.pool, "p1", { ...item({ requestId: "rm", agent: "other", conversation: "hub:echo:acct-1" }), agentId: "echo" }, trace, ans)).toBe(true); // the item is echo's, the payload says other
      expect(answers).toEqual([]);
      expect(err.mock.calls.flat().join(" ")).toMatch(/refused: its payload names another agent/);
      expect(err.mock.calls.flat().join(" ")).not.toMatch(/private/);
    } finally {
      err.mockRestore();
    }
    expect(await applyItem(t.pool, "p1", { ...item({ requestId: "ra", agent: "echo", conversation: "hub:echo:acct-1" }), agentId: "echo" }, trace, ans)).toBe(true);
    expect(await applyItem(t.pool, "p1", item({ requestId: "rb", conversation: "hub:echo:acct-1" }), trace, ans)).toBe(true); // the payload does not name one: the item's
    expect(answers.map((a) => a[0])).toEqual(["ra", "rb"]);
    expect(await applyItem(t.pool, "p1", { ...item({ requestId: "rn", conversation: "hub:echo:acct-1" }), agentId: null }, trace, ans)).toBe(true);
    expect(answers.map((a) => a[0])).toEqual(["ra", "rb", "rn"]);
    expect((answers[2]![1] as { notFound?: boolean }).notFound).toBe(true); // no agent: nothing is found, nothing is read
  });
  it("another pool's agent, a request with no conversation or no request id: nothing is read; an answer says notFound or the item is dropped, and it is still acknowledged", async () => {
    const answers: [string, any][] = [];
    const ans = async (id: string, b: unknown) => void answers.push([id, b]);
    expect(await applyItem(t.pool, "p1", { ...item({ requestId: "r2", conversation: "c-far" }), agentId: "far" }, trace, ans)).toBe(true);
    expect(answers.at(-1)![1]).toEqual({ messages: [], notFound: true });
    expect(await applyItem(t.pool, "p1", item({ agent: "echo", conversation: "x" }), trace, ans)).toBe(true); // no request id: nobody to answer
    expect(await applyItem(t.pool, "p1", item({ requestId: "r3", agent: "echo" }), trace, ans)).toBe(true);
    expect(answers.map((a) => a[0])).toEqual(["r2", "r3"]);
    expect(answers.at(-1)![1]).toEqual({ messages: [], notFound: true });
  });
  it("the text of the chat is not written to the log or stored again by the answer (nothing is kept here but the answer's trip)", async () => {
    await conv("c");
    await turn("c", 1, "a very private question", [["1", "send", "a very private answer"]]);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const out = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      await applyItem(t.pool, "p1", item({ requestId: "r4", agent: "echo", conversation: "c" }), trace, async () => {});
      const said = [...log.mock.calls, ...err.mock.calls, ...out.mock.calls].flat().join(" ");
      expect(said).not.toMatch(/private/);
    } finally {
      log.mockRestore();
      err.mockRestore();
      out.mockRestore();
    }
    expect((await t.pool.query("SELECT count(*)::int AS n FROM work WHERE payload::text LIKE '%private%'")).rows[0].n).toBe(0);
  });
});
