import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { makeTestDb, type TestDb } from "../db/testdb";
import { teamsInbound } from "./teams";
import { applyItem } from "../cloud/link";
import { claimNext } from "../queue/conversation";
import { TeamsConnector, type TeamsActivity } from "../../connector/teams";

let t: TestDb;
beforeAll(async () => { t = await makeTestDb("teams"); });
afterAll(async () => { await t.drop(); });
beforeEach(async () => {
  for (const tb of ["run_event", "message", "turn", "work", "conversation", "agent", "pool"]) await t.pool.query(`DELETE FROM ${tb}`);
  await t.pool.query("INSERT INTO pool (id, name) VALUES ('p1','one')");
  await t.pool.query("INSERT INTO agent (id, pool_id, config) VALUES ('nova','p1','{}')");
});

const activity = (over: Partial<TeamsActivity> = {}): TeamsActivity => ({
  type: "message",
  text: "<at>Nova</at> draft today's invoices",
  serviceUrl: "https://smba.trafficmanager.net/teams",
  channelId: "msteams",
  from: { id: "29:user", name: "Rod", aadObjectId: "aad-rod" },
  recipient: { id: "28:bot" },
  conversation: { id: "a:1conv", conversationType: "personal", tenantId: "tenant-1" },
  ...over,
});
let n = 0;
const item = (a: TeamsActivity) => ({ id: `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`, kind: "teams" as const, agentId: "nova", payload: { activity: a }, createdAt: "" });
const noTrace = async () => { throw new Error("no trace asked"); };

describe("teamsInbound", () => {
  it("reads the text, the sender and the reply address from the activity", () => {
    const m = teamsInbound(activity())!;
    expect(m).toMatchObject({ conversationId: "a:1conv", userId: "aad-rod", text: "draft today's invoices" });
    expect(m.channelRef).toMatchObject({ serviceUrl: "https://smba.trafficmanager.net/teams/", conversationId: "a:1conv", conversationType: "personal", tenantId: "tenant-1" });
  });
  it("is null for an activity that is not a message, or has no address", () => {
    expect(teamsInbound(activity({ type: "typing" }))).toBeNull();
    expect(teamsInbound(activity({ serviceUrl: undefined }))).toBeNull();
  });
  it("turns an agent command into its ! form, and leaves /new and /stop for the queue", () => {
    expect(teamsInbound(activity({ text: "/status" }))!.text).toBe("!status");
    expect(teamsInbound(activity({ text: "<at>Nova</at> /new" }))!.text).toBe("/new");
    expect(teamsInbound(activity({ text: "/stop" }))!.text).toBe("/stop");
  });
});

describe("a Teams item in the queue", () => {
  it("saves the reply address with the conversation, and the turn payload and the restart notice carry it", async () => {
    expect(await applyItem(t.pool, "p1", item(activity()), noTrace)).toBe(true);
    const ref = (await t.pool.query("SELECT channel, channel_ref FROM conversation WHERE id = 'a:1conv'")).rows[0];
    expect(ref.channel).toBe("teams");
    expect(ref.channel_ref).toMatchObject({ serviceUrl: "https://smba.trafficmanager.net/teams/" });
    await t.pool.query("UPDATE conversation SET ready_at = now() - interval '1 second'");
    const w = await claimNext(t.pool, { poolId: "p1", workerId: "w1" });
    expect(w!.payload).toMatchObject({ channel: "teams", user: "aad-rod", text: "draft today's invoices", channelRef: { conversationId: "a:1conv" } });
  });
  it("an activity that is not a message is dropped, and counts as stored", async () => {
    expect(await applyItem(t.pool, "p1", item(activity({ type: "conversationUpdate" })), noTrace)).toBe(true);
    expect((await t.pool.query("SELECT count(*)::int n FROM message")).rows[0].n).toBe(0);
  });
  it("/stop typed with a mention still stops: the unread messages go away", async () => {
    await applyItem(t.pool, "p1", item(activity({ text: "hello" })), noTrace);
    expect((await t.pool.query("SELECT count(*)::int n FROM message")).rows[0].n).toBe(1);
    await applyItem(t.pool, "p1", item(activity({ text: "<at>Nova</at> /stop" })), noTrace);
    expect((await t.pool.query("SELECT count(*)::int n FROM message")).rows[0].n).toBe(0);
  });
});

describe("a Teams item for a disabled agent", () => {
  it("is acked (true) and queues nothing: no conversation, message or turn", async () => {
    await t.pool.query("UPDATE agent SET enabled = false WHERE id = 'nova'");
    expect(await applyItem(t.pool, "p1", item(activity()), noTrace)).toBe(true);
    for (const tb of ["conversation", "message", "work"]) expect((await t.pool.query(`SELECT 1 FROM ${tb}`)).rowCount).toBe(0);
  });
});

describe("the worker replies on an adopted reference", () => {
  /** A fake Bot Framework: records each request, answers the token and the activities. */
  function fakeBot() {
    const calls: { method: string; url: string; body: string }[] = [];
    const f = (async (url: string, init?: { method?: string; body?: string }) => {
      calls.push({ method: init?.method ?? "GET", url: String(url), body: String(init?.body ?? "") });
      if (String(url).includes("oauth2/v2.0/token")) return new Response(JSON.stringify({ access_token: "bot-tok", expires_in: 3600 }));
      return new Response(JSON.stringify({ id: "act-1" }));
    }) as unknown as typeof fetch;
    return { f, calls };
  }
  const connector = (f: typeof fetch) => new TeamsConnector({ appId: "app", appPassword: "secret", tenantId: "tenant-1", fetchImpl: f, validateToken: async () => true, workingCue: "none", streamOnlyWhenAsked: true, notesAsTrace: true });

  it("posts the answer, and writes the trace card then edits it in place, at the saved serviceUrl", async () => {
    const bot = fakeBot();
    const c = connector(bot.f);
    c.adopt("a:1conv", teamsInbound(activity())!.channelRef);
    const r = c.reply("a:1conv", { stream: false });
    // The worker's work log is a note: first a POST, then edits of the same activity (notesAsTrace).
    const card = await r.note!(undefined, "🔧 Bash: ls");
    await r.note!(card, "🔧 Bash: ls | 🔧 Read: a.ts");
    const id = await r.send("working on it");
    await r.finalize(id, "done");
    const acts = bot.calls.filter((x) => x.url.includes("/activities"));
    expect(acts.every((x) => x.url.startsWith("https://smba.trafficmanager.net/teams/v3/conversations/a%3A1conv/activities"))).toBe(true);
    expect(acts.slice(0, 2).map((x) => x.method)).toEqual(["POST", "PUT"]);
    expect(acts[1].url.endsWith("/activities/act-1")).toBe(true);
    expect(acts.length).toBeGreaterThanOrEqual(4);
  });
  it("without the reference the connector sends nothing (the failure this adoption removes)", async () => {
    const bot = fakeBot();
    const r = connector(bot.f).reply("a:1conv", { stream: false });
    await r.send("hello").catch(() => {});
    expect(bot.calls.filter((x) => x.url.includes("/activities"))).toHaveLength(0);
  });
});
