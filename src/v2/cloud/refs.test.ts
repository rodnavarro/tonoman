// runtime-api resolves the `registry:` refs of its OWN pool's agents through Cloud (`POST /v1/runtime/secrets/resolve`, with the pool credential) and
// hands the values to the worker with the roster. A value lives in memory only: never in the database, never in a log.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { makeTestDb, type TestDb } from "../db/testdb";
import { createApi, hashToken } from "../api/server";
import { seal } from "./seal";
import { RegistryRefs } from "./refs";
import { rosterTag } from "../worker/rosterrow";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const SEAL = "ab".repeat(32);
const BOT = "xoxb-SECRET-bot-value-0001";
const APP = "xapp-SECRET-app-value-0002";
let t: TestDb;
const servers: Server[] = [];

/** A fake Cloud: it records each call, and answers from `values` by `agent|ref`. */
async function fakeCloud(values: Record<string, string | null>, opts: { status?: number } = {}) {
  const calls: { auth: string; body: { refs: { agent: string; ref: string }[] } }[] = [];
  const s = createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => {
      const body = JSON.parse(b || "{}");
      calls.push({ auth: String(req.headers.authorization), body });
      if (req.url !== "/v1/runtime/secrets/resolve" || req.method !== "POST") return (res.writeHead(404), res.end());
      if (opts.status) return (res.writeHead(opts.status), res.end("{}"));
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ values: body.refs.map((r: { agent: string; ref: string }) => ({ ...r, value: values[`${r.agent}|${r.ref}`] ?? null })) }));
    });
  });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, calls };
}

beforeAll(async () => { t = await makeTestDb("registryrefs"); });
afterAll(async () => { await t.drop(); });
afterEach(async () => {
  for (const s of servers.splice(0)) (s.closeAllConnections(), s.close());
  vi.restoreAllMocks();
});
beforeEach(async () => {
  for (const tb of ["sealed_credential", "agent", "pool"]) await t.pool.query(`DELETE FROM ${tb}`);
  await t.pool.query("INSERT INTO pool (id, name, token_hash) VALUES ('p1','one',$1), ('p2','two',$2)", [hashToken("w1"), hashToken("w2")]);
  for (const [pool, cred] of [["p1", "cred-p1"], ["p2", "cred-p2"]]) await t.pool.query("INSERT INTO sealed_credential (pool_id, name, sealed) VALUES ($1,'cloud',$2)", [pool, seal(cred, SEAL)]);
});

const entry = (guid: string, over: Record<string, unknown> = {}) => ({ guid, name: guid, channel: "slack", botTokenRef: `registry:slack.bot-token:${guid}`, appTokenRef: `registry:slack.app-token:${guid}`, ...over });
const addAgent = (pool: string, guid: string, over: Record<string, unknown> = {}) => t.pool.query("INSERT INTO agent (id, pool_id, source, config) VALUES ($1,$2,'cloud',$3)", [guid, pool, JSON.stringify(entry(guid, over))]);
const rows = async (pool: string) => (await t.pool.query("SELECT id, source, config FROM agent WHERE pool_id = $1 ORDER BY id", [pool])).rows;

describe("RegistryRefs.resolve", () => {
  it("asks Cloud with the pool's own credential for the registry refs of that pool's agents, and gives the values by agent", async () => {
    await addAgent("p1", "g1");
    const cloud = await fakeCloud({ "g1|registry:slack.bot-token:g1": BOT, "g1|registry:slack.app-token:g1": APP });
    const refs = new RegistryRefs(t.pool, { sealKey: SEAL, cloudUrl: cloud.url });
    const out = await refs.resolve("p1", await rows("p1"));
    expect(out.get("g1")).toEqual({ botToken: BOT, appToken: APP });
    expect(cloud.calls).toHaveLength(1);
    expect(cloud.calls[0].auth).toBe("Bearer cred-p1");
    expect(cloud.calls[0].body.refs).toEqual([{ agent: "g1", ref: "registry:slack.bot-token:g1" }, { agent: "g1", ref: "registry:slack.app-token:g1" }]);
  });

  it("never asks for another pool's agent, and never uses another pool's credential", async () => {
    await addAgent("p1", "g1");
    await addAgent("p2", "g2");
    const cloud = await fakeCloud({});
    const refs = new RegistryRefs(t.pool, { sealKey: SEAL, cloudUrl: cloud.url });
    await refs.resolve("p1", await rows("p2")); // rows of another pool given by mistake
    await refs.resolve("p1", await rows("p1"));
    const asked = cloud.calls.flatMap((c) => c.body.refs.map((r) => r.agent));
    expect(asked).not.toContain("g2");
    expect(cloud.calls.every((c) => c.auth === "Bearer cred-p1")).toBe(true);
  });

  it("sends only registry refs: a mounted ref, no ref, a file agent and a row of another channel cost no call", async () => {
    await addAgent("p1", "m1", { botTokenRef: "slack-a:BOT", appTokenRef: "slack-a:APP" });
    await addAgent("p1", "n1", { botTokenRef: null, appTokenRef: null });
    const cloud = await fakeCloud({});
    const refs = new RegistryRefs(t.pool, { sealKey: SEAL, cloudUrl: cloud.url });
    const all = [...(await rows("p1")), { id: "f1", source: "file", config: { config: { channel: "slack" } } }];
    expect((await refs.resolve("p1", all)).size).toBe(0);
    expect(cloud.calls).toHaveLength(0);
  });

  it("a ref that Cloud cannot resolve (null) is left out, and the log names the agent and the ref, never a value", async () => {
    await addAgent("p1", "g1");
    await addAgent("p1", "g3");
    const cloud = await fakeCloud({ "g1|registry:slack.bot-token:g1": BOT, "g1|registry:slack.app-token:g1": APP, "g3|registry:slack.bot-token:g3": BOT });
    const log: string[] = [];
    const refs = new RegistryRefs(t.pool, { sealKey: SEAL, cloudUrl: cloud.url, log: (l) => log.push(l) });
    const out = await refs.resolve("p1", await rows("p1"));
    expect(out.get("g1")).toEqual({ botToken: BOT, appToken: APP });
    expect(out.get("g3")).toEqual({ botToken: BOT }); // the app token did not resolve: not there
    const text = log.join("\n");
    expect(text).toContain("g3");
    expect(text).toContain("registry:slack.app-token:g3");
    expect(text).not.toMatch(/SECRET/);
  });

  it("a refused credential (401) or a fault (5xx) gives no values, says so once, and does not throw", async () => {
    await addAgent("p1", "g1");
    for (const status of [401, 503]) {
      const cloud = await fakeCloud({}, { status });
      const log: string[] = [];
      const refs = new RegistryRefs(t.pool, { sealKey: SEAL, cloudUrl: cloud.url, log: (l) => log.push(l) });
      expect((await refs.resolve("p1", await rows("p1"))).size).toBe(0);
      await refs.resolve("p1", await rows("p1"));
      expect(log.filter((l) => l.includes(String(status))).length, String(status)).toBe(1);
    }
  });

  it("a pool with no Cloud credential gets no values and no call", async () => {
    await t.pool.query("DELETE FROM sealed_credential WHERE pool_id = 'p1'");
    await addAgent("p1", "g1");
    const cloud = await fakeCloud({ "g1|registry:slack.bot-token:g1": BOT });
    const refs = new RegistryRefs(t.pool, { sealKey: SEAL, cloudUrl: cloud.url });
    expect((await refs.resolve("p1", await rows("p1"))).size).toBe(0);
    expect(cloud.calls).toHaveLength(0);
  });

  it("keeps a value in memory for a short time, so a busy roster does not call Cloud each time; a null is kept a shorter time; a new ref is asked for at once", async () => {
    await addAgent("p1", "g1");
    const cloud = await fakeCloud({ "g1|registry:slack.bot-token:g1": BOT });
    let now = 1_000_000;
    const refs = new RegistryRefs(t.pool, { sealKey: SEAL, cloudUrl: cloud.url, now: () => now, ttlMs: 60_000, missTtlMs: 15_000 });
    await refs.resolve("p1", await rows("p1"));
    await refs.resolve("p1", await rows("p1"));
    expect(cloud.calls).toHaveLength(1);
    now += 16_000; // the null (the app token) is asked again, the bot token is not
    await refs.resolve("p1", await rows("p1"));
    expect(cloud.calls).toHaveLength(2);
    expect(cloud.calls[1].body.refs.map((r) => r.ref)).toEqual(["registry:slack.app-token:g1"]);
    now += 61_000; // everything is asked again
    await refs.resolve("p1", await rows("p1"));
    expect(cloud.calls).toHaveLength(3);
    await t.pool.query("UPDATE agent SET config = jsonb_set(config, '{botTokenRef}', '\"registry:slack.bot-token:g1:v2\"') WHERE id = 'g1'");
    await refs.resolve("p1", await rows("p1"));
    expect(cloud.calls[3].body.refs.map((r) => r.ref)).toContain("registry:slack.bot-token:g1:v2");
  });

  it("asks in batches of at most 200 refs", async () => {
    for (let i = 0; i < 120; i++) await addAgent("p1", `a${String(i).padStart(3, "0")}`);
    const cloud = await fakeCloud({});
    const refs = new RegistryRefs(t.pool, { sealKey: SEAL, cloudUrl: cloud.url });
    await refs.resolve("p1", await rows("p1"));
    expect(cloud.calls.map((c) => c.body.refs.length)).toEqual([200, 40]);
  });
});

describe("GET /v1/roster with values", () => {
  let api: Server;
  let base: string;
  afterEach(() => (api?.closeAllConnections(), api?.close()));
  const start = async (cloudUrl: string, log: (s: string) => void = () => {}) => {
    const registryRefs = new RegistryRefs(t.pool, { sealKey: SEAL, cloudUrl, log });
    api = createApi({ db: t.pool, registryRefs });
    await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  };
  const roster = (token = "w1") => fetch(base + "/v1/roster", { headers: { authorization: `Bearer ${token}` } });

  it("a Cloud row with registry refs carries `resolved`; the values are in no table of the database, and in no log", async () => {
    await addAgent("p1", "g1");
    const cloud = await fakeCloud({ "g1|registry:slack.bot-token:g1": BOT, "g1|registry:slack.app-token:g1": APP });
    const logs: string[] = [];
    const spies = ["log", "error", "warn", "info"].map((m) => vi.spyOn(console, m as "log").mockImplementation((...a) => void logs.push(a.join(" "))));
    const writes: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((c) => (writes.push(String(c)), true));
    await start(cloud.url, (l) => logs.push(l));
    const body = await (await roster()).json();
    expect(body.agents[0].resolved).toEqual({ botToken: BOT, appToken: APP });
    // The refs themselves are still there for the worker, and the values are nowhere else.
    expect(body.agents[0].config.botTokenRef).toBe("registry:slack.bot-token:g1");
    for (const tb of ["agent", "work", "message", "run_event", "sealed_credential", "pool", "conversation"]) expect(JSON.stringify((await t.pool.query(`SELECT * FROM ${tb}`)).rows), tb).not.toMatch(/SECRET/);
    expect(logs.join("\n") + writes.join("\n")).not.toMatch(/SECRET/);
    spies.forEach((s) => s.mockRestore());
  });

  it("another pool's token gets only its own agents, and Cloud is never asked for the first pool's refs", async () => {
    await addAgent("p1", "g1");
    await addAgent("p2", "g2");
    const cloud = await fakeCloud({ "g1|registry:slack.bot-token:g1": BOT, "g2|registry:slack.bot-token:g2": BOT });
    await start(cloud.url);
    const body = await (await roster("w2")).json();
    expect(body.agents.map((a: { id: string }) => a.id)).toEqual(["g2"]);
    expect(cloud.calls.flatMap((c) => c.body.refs.map((r) => r.agent))).toEqual(["g2", "g2"]);
    expect(cloud.calls[0].auth).toBe("Bearer cred-p2");
  });

  it("a roster with no registry refs is as before, with no `resolved` and no call", async () => {
    await addAgent("p1", "m1", { botTokenRef: "slack-a:BOT", appTokenRef: "slack-a:APP" });
    const cloud = await fakeCloud({});
    await start(cloud.url);
    const body = await (await roster()).json();
    expect(body.agents[0].resolved).toBeUndefined();
    expect(cloud.calls).toHaveLength(0);
  });

  it("a Cloud that is down leaves the roster answering, without values", async () => {
    await addAgent("p1", "g1");
    const cloud = await fakeCloud({}, { status: 503 });
    await start(cloud.url);
    const r = await roster();
    expect(r.status).toBe(200);
    expect((await r.json()).agents[0].resolved).toBeUndefined();
  });

  it("a worker that has the version AND the values gets 304; a worker that sends no tag, or an old one, gets the full answer when there are values", async () => {
    await addAgent("p1", "g1");
    const cloud = await fakeCloud({ "g1|registry:slack.bot-token:g1": BOT, "g1|registry:slack.app-token:g1": APP });
    await start(cloud.url);
    const first = await (await roster()).json();
    const tag = rosterTag(first.agents);
    expect(tag).toMatch(/^[0-9a-f]{16}$/);
    const ask = (q: string) => fetch(base + `/v1/roster?${q}`, { headers: { authorization: "Bearer w1" } });
    expect((await ask(`since=${first.version}&tag=${tag}`)).status).toBe(304);
    expect((await ask(`since=${first.version}`)).status).toBe(200); // no tag: the worker may hold old values
    expect((await ask(`since=${first.version}&tag=0000000000000000`)).status).toBe(200);
  });

  it("a rotated token is handed over: the version did not change, the values did, so the answer is 200 with the new values and a new tag (cloud#422)", async () => {
    await addAgent("p1", "g1");
    const values: Record<string, string | null> = { "g1|registry:slack.bot-token:g1": BOT, "g1|registry:slack.app-token:g1": APP };
    const cloud = await fakeCloud(values);
    let now = 1_000_000;
    const registryRefs = new RegistryRefs(t.pool, { sealKey: SEAL, cloudUrl: cloud.url, now: () => now, ttlMs: 60_000 });
    api = createApi({ db: t.pool, registryRefs });
    await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
    const first = await (await roster()).json();
    const tag = rosterTag(first.agents);
    values["g1|registry:slack.bot-token:g1"] = "xoxb-SECRET-ROTATED-0003"; // Cloud rotates the token
    const ask = () => fetch(base + `/v1/roster?since=${first.version}&tag=${tag}`, { headers: { authorization: "Bearer w1" } });
    expect((await ask()).status).toBe(304); // still inside the time a value is kept
    now += 61_000;
    const r = await ask();
    expect(r.status).toBe(200);
    const body = await r.json();
    expect(body.version).toBe(first.version);
    expect(body.agents[0].resolved.botToken).toBe("xoxb-SECRET-ROTATED-0003");
    expect(rosterTag(body.agents)).not.toBe(tag);
  });

  it("a roster with no registry refs has an empty tag, and since alone gives 304 as before", async () => {
    await addAgent("p1", "m1", { botTokenRef: "slack-a:BOT", appTokenRef: "slack-a:APP" });
    const cloud = await fakeCloud({});
    await start(cloud.url);
    const first = await (await roster()).json();
    expect(rosterTag(first.agents)).toBe("");
    expect((await fetch(base + `/v1/roster?since=${first.version}`, { headers: { authorization: "Bearer w1" } })).status).toBe(304);
  });
});

describe("RegistryRefs.valuesOf (the keys of an agent's inference route)", () => {
  it("asks Cloud for the refs of one agent of the pool, with the pool's credential, and gives the values by ref; a ref that does not resolve is left out", async () => {
    await addAgent("p1", "g1");
    const cloud = await fakeCloud({ "g1|registry:inference-api-key-g1": "sk-ant-SECRET-route-key", "g1|registry:inference-key-g1": null });
    const refs = new RegistryRefs(t.pool, { sealKey: SEAL, cloudUrl: cloud.url });
    const got = await refs.valuesOf("p1", "g1", ["registry:inference-api-key-g1", "registry:inference-key-g1"]);
    expect([...got.entries()]).toEqual([["registry:inference-api-key-g1", "sk-ant-SECRET-route-key"]]);
    expect(cloud.calls).toHaveLength(1);
    expect(cloud.calls[0]!.body.refs).toEqual([{ agent: "g1", ref: "registry:inference-api-key-g1" }, { agent: "g1", ref: "registry:inference-key-g1" }]);
  });
  it("an agent of another pool, or no agent, gets nothing and Cloud is not asked", async () => {
    await addAgent("p2", "g2");
    const cloud = await fakeCloud({ "g2|registry:inference-api-key-g2": "sk-ant-SECRET-route-key" });
    const refs = new RegistryRefs(t.pool, { sealKey: SEAL, cloudUrl: cloud.url });
    expect((await refs.valuesOf("p1", "g2", ["registry:inference-api-key-g2"])).size).toBe(0);
    expect((await refs.valuesOf("p1", "nobody", ["registry:x"])).size).toBe(0);
    expect(cloud.calls).toHaveLength(0);
  });
  it("a value is kept in memory for a short time (one call to Cloud for two turns), and is in no log", async () => {
    await addAgent("p1", "g1");
    const cloud = await fakeCloud({ "g1|registry:inference-api-key-g1": "sk-ant-SECRET-route-key" });
    const lines: string[] = [];
    const refs = new RegistryRefs(t.pool, { sealKey: SEAL, cloudUrl: cloud.url, log: (l) => lines.push(l) });
    await refs.valuesOf("p1", "g1", ["registry:inference-api-key-g1"]);
    await refs.valuesOf("p1", "g1", ["registry:inference-api-key-g1"]);
    expect(cloud.calls).toHaveLength(1);
    expect(lines.join(" ")).not.toContain("SECRET");
  });
  it("a Cloud that does not answer gives no values and does not throw", async () => {
    await addAgent("p1", "g1");
    const cloud = await fakeCloud({}, { status: 500 });
    const refs = new RegistryRefs(t.pool, { sealKey: SEAL, cloudUrl: cloud.url });
    expect((await refs.valuesOf("p1", "g1", ["registry:inference-api-key-g1"])).size).toBe(0);
  });
});
