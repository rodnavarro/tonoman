// The channel of a MESSAGE, not of the conversation, decides the caller identity of a turn (Cloud #574, #576).
// A conversation keeps the channel of its first message. A Hub message in a Teams conversation must not give a Teams identity.
import * as os from "node:os";
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { promises as fs } from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { makeTestDb, type TestDb } from "../db/testdb";
import { enqueueMessage, claimNext, endTurn } from "./conversation";
import { finishWork } from "./work";
import { currentTurnMcp, withTurnMcpServers } from "../worker/turnmcp";
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

let t: TestDb;
beforeAll(async () => { t = await makeTestDb("messagechannel"); });
afterAll(async () => { await t.drop(); });
beforeEach(async () => {
  for (const tb of ["run_event", "message", "turn", "work", "conversation", "worker", "agent", "pool"]) await t.pool.query(`DELETE FROM ${tb}`);
  await t.pool.query("INSERT INTO pool (id, name) VALUES ('p1','one')");
});

const OID = "11111111-2222-4333-8444-555555555555";
const HUB_ACCOUNT = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"; // a Hub account id is a GUID too, and it is not an Entra id
const TID = "99999999-8888-4777-8666-555555555555";
const CONV = "19:shared@thread.v2";
const ready = () => t.pool.query("UPDATE conversation SET ready_at = now() - interval '1 second' WHERE id = $1", [CONV]);
const base = { conversationId: CONV, agentId: "bot", poolId: "p1" };

/** What a stub MCP server sees for the claimed turn: the worker's own code writes the config and the call is made with it. */
async function seenBy(payload: Record<string, unknown>): Promise<Record<string, string | string[] | undefined>> {
  let seen: Record<string, string | string[] | undefined> = {};
  const srv = http.createServer((req, res) => ((seen = { ...req.headers }), res.end("{}")));
  await new Promise<void>((ok) => srv.listen(0, "127.0.0.1", ok));
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "msgchan-"));
  try {
    await withTurnMcpServers(
      { ...payload, mcpCallerIdentity: ["tools"], mcpServers: [{ name: "tools", url: `http://127.0.0.1:${(srv.address() as { port: number }).port}/mcp`, headers: { Authorization: "Bearer b" } }] },
      async () => {
        const cfg = JSON.parse(await fs.readFile(currentTurnMcp()!.file, "utf8")) as { mcpServers: { tools: { url: string; headers: Record<string, string> } } };
        await fetch(cfg.mcpServers.tools.url, { headers: cfg.mcpServers.tools.headers });
      },
      { tmpRoot: root },
    );
  } finally {
    srv.close();
    await fs.rm(root, { recursive: true, force: true });
  }
  return seen;
}

describe("the channel of the message of this turn (Cloud #576)", () => {
  it("a Teams message gives a Teams turn that sends the oid; a Hub message in the same conversation gives a Hub turn that sends none", async () => {
    await enqueueMessage(t.pool, { ...base, channel: "teams", channelRef: { tenantId: TID }, userId: OID, text: "from teams" });
    await ready();
    const first = await claimNext(t.pool, { poolId: "p1", workerId: "w1" });
    expect(first!.payload).toMatchObject({ channel: "teams", messageChannel: "teams", user: OID });
    expect(await seenBy(first!.payload as Record<string, unknown>)).toMatchObject({ "x-tonoman-caller-oid": OID, "x-tonoman-caller-tid": TID, "x-tonoman-caller-channel": "teams" });
    await finishWork(t.pool, first!.id, "w1", { state: "done" });
    await endTurn(t.pool, first!.id, { state: "done" });

    // The Hub message joins the Teams conversation: the conversation keeps `teams`, the message says `hub`.
    await enqueueMessage(t.pool, { ...base, channel: "hub", userId: HUB_ACCOUNT, text: "from the hub" });
    await ready();
    const second = await claimNext(t.pool, { poolId: "p1", workerId: "w1" });
    expect(second!.payload).toMatchObject({ channel: "teams", messageChannel: "hub", user: HUB_ACCOUNT });
    const seen = await seenBy(second!.payload as Record<string, unknown>);
    expect(seen["x-tonoman-caller-oid"]).toBeUndefined();
    expect(seen["x-tonoman-caller-tid"]).toBeUndefined();
    expect(seen["x-tonoman-caller-channel"]).toBe("hub");
  });

  it("a row from before the change (no channel on the message) gives no identity", async () => {
    await enqueueMessage(t.pool, { ...base, channel: "teams", channelRef: { tenantId: TID }, userId: OID, text: "old" });
    await t.pool.query("UPDATE message SET channel = NULL");
    await ready();
    const c = await claimNext(t.pool, { poolId: "p1", workerId: "w1" });
    expect(c!.payload).not.toHaveProperty("messageChannel");
    const seen = await seenBy(c!.payload as Record<string, unknown>);
    expect(seen["x-tonoman-caller-oid"]).toBeUndefined();
    expect(seen["x-tonoman-caller-channel"]).toBeUndefined();
  });
});
