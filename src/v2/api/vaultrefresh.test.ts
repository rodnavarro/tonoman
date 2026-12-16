// runtime-api and the refresh of a vault: Cloud's item `vault_changed {vault}` becomes a work item, the claim gives it a turn token, and the index the worker
// worked out is published to Cloud by runtime-api with the pool credential, after checks: the vault must be the one of the item, and the result is small.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { makeTestDb, type TestDb } from "../db/testdb";
import { createApi, hashToken } from "./server";
import { applyItem } from "../cloud/link";
import { MAX_INDEX_BYTES, VaultIndex, indexFromResult } from "../cloud/vaultindex";
import { verifyTurnToken } from "../turntoken";

const KEY = "ab".repeat(32);
let t: TestDb;
let srv: Server;
let base: string;
let published: { vault: string; body: any }[] = [];
let ended: string[] = [];
const WORKER = { authorization: "Bearer worker-token", "content-type": "application/json" };
const ID = (n: number) => `item-${n}`;

beforeAll(async () => {
  t = await makeTestDb("vaultrefresh");
  const vaultIndex = { publish: async (_p: string, vault: string, body: unknown) => void published.push({ vault, body }) };
  srv = createApi({ db: t.pool, turnKey: KEY, cloudApiUrl: "https://cloud.example.test", vaultIndex, turnEnds: { end: async (_p, w) => void ended.push(w) } });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
});
afterAll(async () => {
  srv.closeAllConnections();
  srv.close();
  await t.drop();
});
beforeEach(async () => {
  published = [];
  ended = [];
  for (const tb of ["run_event", "work", "worker", "agent", "pool"]) await t.pool.query(`DELETE FROM ${tb}`);
  await t.pool.query("INSERT INTO pool (id, name, token_hash) VALUES ('p1','one',$1), ('p2','two',$2)", [hashToken("worker-token"), hashToken("w2")]);
  await t.pool.query("INSERT INTO agent (id, pool_id, config) VALUES ('a1','p1','{}'), ('a2','p2','{}')");
});
const noTrace = async () => { throw new Error("no trace"); };
const item = (n: number, over: Record<string, unknown> = {}) => ({ id: ID(n), kind: "vault_changed" as never, agentId: "a1", payload: { vault: "v1" }, createdAt: "", ...over });
async function claim() {
  const hello = await (await fetch(base + "/v1/workers/hello", { method: "POST", headers: WORKER, body: JSON.stringify({ version: "t", slots: 2 }) })).json();
  const r = await fetch(base + "/v1/work?wait=1", { headers: { ...WORKER, "x-worker-id": hello.workerId } });
  return { status: r.status, workerId: hello.workerId as string, item: r.status === 200 ? ((await r.json()) as { id: string; kind: string; payload: Record<string, any> }) : undefined };
}
const finish = async (c: { workerId: string; item?: { id: string } }, result: unknown, state = "done") =>
  fetch(`${base}/v1/work/${c.item!.id}/result`, { method: "POST", headers: { ...WORKER, "x-worker-id": c.workerId }, body: JSON.stringify({ state, result }) });
const pub = (over: Record<string, unknown> = {}) => ({ state: "fresh", revision: "abc", generatedAt: "2026-12-01T10:00:00Z", stats: { links: 2 }, graph: { nodes: [{ id: "a", label: "A", degree: 1 }], edges: [] }, ...over });

describe("the item", () => {
  it("vault_changed {vault} for an agent of the pool becomes ONE work item for the vault, and an item sent again gives no second one", async () => {
    expect(await applyItem(t.pool, "p1", item(1), noTrace)).toBe(true);
    expect(await applyItem(t.pool, "p1", item(1), noTrace)).toBe(true);
    const rows = (await t.pool.query("SELECT kind, state, payload FROM work WHERE pool_id = 'p1'")).rows;
    expect(rows).toEqual([{ kind: "vault_refresh", state: "queued", payload: { vault: "v1", agent: "a1" } }]);
  });
  it("one waiting item for each vault: a second change of the same vault, while one waits, adds none; another vault adds one", async () => {
    await applyItem(t.pool, "p1", item(1), noTrace);
    await applyItem(t.pool, "p1", item(2), noTrace);
    await applyItem(t.pool, "p1", item(3, { payload: { vault: "v2" } }), noTrace);
    expect((await t.pool.query("SELECT payload->>'vault' v FROM work ORDER BY v")).rows.map((r) => r.v)).toEqual(["v1", "v2"]);
  });
  it("an item with no vault, no agent, or an agent that is switched off or of another pool is acknowledged and dropped", async () => {
    await applyItem(t.pool, "p1", item(1, { payload: {} }), noTrace);
    await applyItem(t.pool, "p1", item(2, { agentId: null }), noTrace);
    await applyItem(t.pool, "p1", item(3, { agentId: "a2" }), noTrace); // an agent of another pool
    await t.pool.query("UPDATE agent SET enabled = false WHERE id = 'a1'");
    expect(await applyItem(t.pool, "p1", item(4), noTrace)).toBe(true);
    expect((await t.pool.query("SELECT 1 FROM work")).rowCount).toBe(0);
  });
});

describe("the claim", () => {
  it("carries a turn token for that agent and no person (user \"-\"), the vault, and Cloud's API address", async () => {
    await applyItem(t.pool, "p1", item(1), noTrace);
    const c = await claim();
    expect(c.item!.kind).toBe("vault_refresh");
    expect(c.item!.payload).toMatchObject({ vault: "v1", agent: "a1", cloudApiUrl: "https://cloud.example.test" });
    const claims = verifyTurnToken(KEY, c.item!.payload.turnToken as string, Math.floor(Date.now() / 1000));
    expect(claims).toMatchObject({ pool: "p1", agent: "a1", user: "-", turn: c.item!.id });
  });
});

describe("the refresh of a person's own vault", () => {
  it("Cloud names the owner (payload.user, an account id): the claim's token is for THAT person, whose reach has their own vault (the agent's grants do not)", async () => {
    await applyItem(t.pool, "p1", item(1, { payload: { vault: "v-person", user: "acct-uuid-1" } }), noTrace);
    expect((await t.pool.query("SELECT payload FROM work")).rows[0].payload).toEqual({ vault: "v-person", agent: "a1", user: "acct-uuid-1" });
    const c = await claim();
    expect(verifyTurnToken(KEY, c.item!.payload.turnToken as string, Math.floor(Date.now() / 1000))).toMatchObject({ agent: "a1", user: "acct-uuid-1" });
  });
  it("a user that is not a sane string is not taken (no person: the agent's own reach, as before)", async () => {
    for (const [n, user] of [[1, 5], [2, ""], [3, "x".repeat(300)], [4, { a: 1 }]] as const) {
      await t.pool.query("DELETE FROM work");
      await applyItem(t.pool, "p1", item(n, { payload: { vault: "v-" + n, user } }), noTrace);
      expect((await t.pool.query("SELECT payload FROM work")).rows[0].payload).toEqual({ vault: "v-" + n, agent: "a1" });
    }
  });
});

describe("the result", () => {
  it("the index the worker worked out is published for the vault of the item, only its known fields, and the token ends", async () => {
    await applyItem(t.pool, "p1", item(1), noTrace);
    const c = await claim();
    const r = await finish(c, { vault: "v1", publish: pub({ extra: "not a field of the index", text: "page text" }) });
    expect(r.status).toBe(200);
    expect(published).toHaveLength(1);
    expect(published[0].vault).toBe("v1");
    expect(Object.keys(published[0].body).sort()).toEqual(["generatedAt", "graph", "revision", "state", "stats"]);
    expect(ended).toEqual([c.item!.id]);
  });
  it("a result that names ANOTHER vault than the item's publishes nothing (a worker cannot publish an index for a vault it was not asked about)", async () => {
    await applyItem(t.pool, "p1", item(1), noTrace);
    const c = await claim();
    expect((await finish(c, { vault: "v-other", publish: pub() })).status).toBe(200);
    expect(published).toHaveLength(0);
  });
  it("a result that is not an index, or has no publish (an archived vault), or a job that failed, publishes nothing", async () => {
    for (const [i, result, state] of [
      [2, { vault: "v1", publish: { state: "weird" } }, "done"],
      [3, { vault: "v1", publish: null }, "done"],
      [4, "text", "done"],
      [5, { vault: "v1", publish: pub() }, "failed"],
    ] as const) {
      await t.pool.query("DELETE FROM work");
      await applyItem(t.pool, "p1", item(10 + i, { payload: { vault: "v1" } }), noTrace);
      const c = await claim();
      await finish(c, result, state);
    }
    expect(published).toHaveLength(0);
  });
  it("a partial refresh ('soon': still reading) queues the vault again, once, and a chain stops after 50 rounds", async () => {
    await applyItem(t.pool, "p1", item(1), noTrace);
    const c = await claim();
    await finish(c, { vault: "v1", publish: pub({ state: "stale", detail: "40 of 90 pages read so far; still reading" }), again: "soon" });
    const q = (await t.pool.query("SELECT payload FROM work WHERE state = 'queued' AND kind = 'vault_refresh'")).rows;
    expect(q).toHaveLength(1);
    expect(q[0].payload).toMatchObject({ vault: "v1", agent: "a1", round: 1 });
    await t.pool.query("DELETE FROM work");
    await t.pool.query("INSERT INTO work (id, kind, pool_id, payload) VALUES ('last','vault_refresh','p1','{\"vault\":\"v1\",\"agent\":\"a1\",\"round\":50}')");
    const d = await claim();
    await finish(d, { vault: "v1", publish: pub({ state: "stale" }), again: "soon" });
    expect((await t.pool.query("SELECT 1 FROM work WHERE state = 'queued'")).rowCount).toBe(0);
  });
});

describe("a partial refresh of a person's own vault goes on as that person", () => {
  it("the next round keeps the owner (user), so it can still reach the vault", async () => {
    await applyItem(t.pool, "p1", item(1, { payload: { vault: "v-person", user: "acct-uuid-1" } }), noTrace);
    const c = await claim();
    await finish(c, { vault: "v-person", publish: pub({ state: "stale" }), again: "soon" });
    const q = (await t.pool.query("SELECT payload FROM work WHERE state = 'queued' AND kind = 'vault_refresh'")).rows;
    expect(q[0].payload).toMatchObject({ vault: "v-person", agent: "a1", user: "acct-uuid-1", round: 1 });
  });
});

describe("the index is rebuilt from its known shape: no field of a worker's result carries text through", () => {
  const SECRET = "SECRET PAGE TEXT";
  const from = (publish: Record<string, unknown>) => indexFromResult("v1", { vault: "v1", publish });
  it("stats keep only finite numbers, with a limit on how many", () => {
    const b = from({ state: "fresh", stats: { links: 2, pages: SECRET, nan: Number.NaN, inf: Infinity, nested: { x: 1 }, list: [1], nul: null, ok: 7 } }).body!;
    expect(b.stats).toEqual({ links: 2, ok: 7 });
    expect(JSON.stringify(b)).not.toContain(SECRET);
    const many = from({ state: "fresh", stats: Object.fromEntries(Array.from({ length: 500 }, (_, i) => ["k" + i, i])) }).body!;
    expect(Object.keys(many.stats!).length).toBeLessThanOrEqual(50);
  });
  it("graph nodes keep id, label, folder, stub and degree only; edges source, target and kind only; any other key or value is dropped", () => {
    const g = {
      nodes: [{ id: "a", label: "A", folder: "", stub: false, degree: 2, text: SECRET, title: SECRET, extra: { t: SECRET } }, { id: 5, label: "bad id" }, "text", null, { id: "b", label: SECRET.repeat(100), folder: "f", stub: "yes", degree: "many" }],
      edges: [{ source: "a", target: "b", kind: "link", text: SECRET }, { source: "a", target: "b", kind: SECRET }, { source: 1, target: "b", kind: "link" }, "x"],
      text: SECRET,
    };
    const b = from({ state: "fresh", graph: g }).body!;
    const out = b.graph as { nodes: Record<string, unknown>[]; edges: Record<string, unknown>[]; text?: unknown };
    expect(out.text).toBeUndefined();
    expect(out.nodes[0]).toEqual({ id: "a", label: "A", folder: "", stub: false, degree: 2 });
    expect(out.nodes.map((n) => n.id)).toEqual(["a", "b"]); // the entries that are not nodes are gone
    expect(String(out.nodes[1].label).length).toBeLessThanOrEqual(200);
    expect(out.nodes[1]).toMatchObject({ stub: false, degree: 0 });
    expect(out.edges).toEqual([{ source: "a", target: "b", kind: "link" }]);
    expect(JSON.stringify(b.graph).includes('"text"')).toBe(false);
  });
  it("a graph that is not an object, or has too many nodes or edges, is dropped whole", () => {
    expect(from({ state: "fresh", graph: "text" }).body!.graph).toBeUndefined();
    expect(from({ state: "fresh", graph: { nodes: "x", edges: [] } }).body!.graph).toBeUndefined();
    const big = { nodes: Array.from({ length: 20_001 }, (_, i) => ({ id: "n" + i, label: "n", folder: "", stub: false, degree: 0 })), edges: [] };
    expect(from({ state: "fresh", graph: big }).body!.graph).toBeUndefined();
  });
  it("an index over 1 MiB is dropped (every field is within its limit, the whole is not)", () => {
    const big = { nodes: Array.from({ length: 15_000 }, (_, i) => ({ id: "n" + i, label: "x".repeat(190), folder: "", stub: false, degree: 0 })), edges: [] };
    expect(from({ state: "fresh", graph: big }).body).toBeNull();
    expect(from({ state: "fresh", graph: { nodes: big.nodes.slice(0, 100), edges: [] } }).body).not.toBeNull();
    expect(MAX_INDEX_BYTES).toBe(1024 * 1024);
  });
  it("revision, generatedAt and detail are text of a limited length", () => {
    const b = from({ state: "stale", revision: "r".repeat(5000), generatedAt: "g".repeat(500), detail: "d".repeat(5000) }).body!;
    expect(b.revision!.length).toBeLessThanOrEqual(200);
    expect(b.generatedAt!.length).toBeLessThanOrEqual(40);
    expect(b.detail!.length).toBeLessThanOrEqual(500);
  });
});

describe("publishing to Cloud", () => {
  it("VaultIndex sends PUT /v1/runtime/brains/:id/index with the pool credential, and a Cloud that is down never throws", async () => {
    const calls: { url: string; method: string; auth: string; body: string }[] = [];
    const fetchFn = (async (url: string, init: RequestInit) => {
      calls.push({ url, method: String(init.method), auth: String((init.headers as Record<string, string>).authorization), body: String(init.body) });
      return new Response("{}", { status: calls.length === 1 ? 200 : 503 });
    }) as unknown as typeof fetch;
    const { seal } = await import("../cloud/seal");
    await t.pool.query("INSERT INTO sealed_credential (pool_id, name, sealed) VALUES ('p1','cloud',$1)", [seal("tpc_pool-credential", KEY)]);
    const idx = new VaultIndex(t.pool, { sealKey: KEY, cloudUrl: "https://cloud.example.test", fetchFn });
    await idx.publish("p1", "v 1", pub());
    expect(calls[0]).toMatchObject({ url: "https://cloud.example.test/v1/runtime/brains/v%201/index", method: "PUT", auth: "Bearer tpc_pool-credential" });
    await expect(idx.publish("p1", "v 1", pub())).resolves.toBeUndefined();
    await expect(idx.publish("p2", "v 1", pub())).resolves.toBeUndefined(); // a pool with no credential: nothing sent
    expect(calls).toHaveLength(2);
  });
});
