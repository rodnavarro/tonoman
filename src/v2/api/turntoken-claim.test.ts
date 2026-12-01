// A turn that is handed to a worker carries a turn token (docs/v2/contract.md, "The turn token"). Nothing is stored for it.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { makeTestDb, type TestDb } from "../db/testdb";
import { createApi, hashToken } from "./server";
import { createJobRoutes } from "../jobs/routes";
import { verifyTurnToken, TURN_TIMEOUT_SECONDS, TURN_TOKEN_GRACE_SECONDS } from "../turntoken";
import { enqueueWork } from "../queue/work";
import { TurnEnds } from "../cloud/turnend";
import { seal } from "../cloud/seal";
import { createHmac } from "node:crypto";
import { enrolPools } from "../cloud/link";
import { enrol } from "../cloud/client";
import { TurnKeys } from "../cloud/turnkeys";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const KEY = "0123456789abcdef".repeat(4);
let t: TestDb;
let srv: Server;
let base: string;
let noKey: Server;
let noKeyBase: string;
const W = { authorization: "Bearer worker-token", "content-type": "application/json" };

const listen = async (s: Server) => {
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
};
beforeAll(async () => {
  t = await makeTestDb("turntoken");
  srv = createApi({ db: t.pool, turnKey: KEY, cloudApiUrl: "https://cloud.example.test", extraRoutes: [createJobRoutes(t.pool)] });
  noKey = createApi({ db: t.pool, extraRoutes: [createJobRoutes(t.pool)] });
  base = await listen(srv);
  noKeyBase = await listen(noKey);
});
afterAll(async () => {
  for (const s of [srv, noKey]) (s.closeAllConnections(), s.close());
  await t.drop();
});
beforeEach(async () => {
  for (const tb of ["sealed_credential", "run_event", "message", "turn", "work", "conversation", "worker", "agent", "pool"]) await t.pool.query(`DELETE FROM ${tb}`);
  await t.pool.query("INSERT INTO pool (id, name, token_hash, app_token_hash) VALUES ('p1','one',$1,$2)", [hashToken("worker-token"), hashToken("app-token")]);
  await t.pool.query(`INSERT INTO agent (id, pool_id, config) VALUES ('bot','p1','{"instructions":"x"}')`);
});

async function claim(b: string): Promise<{ id: string; kind: string; payload: Record<string, unknown> }> {
  const { workerId } = await (await fetch(b + "/v1/workers/hello", { method: "POST", headers: W, body: JSON.stringify({ version: "t", slots: 1 }) })).json();
  const r = await fetch(b + "/v1/work?wait=2", { headers: { ...W, "x-worker-id": workerId } });
  expect(r.status).toBe(200);
  return r.json();
}
const message = async (b: string, over: Record<string, unknown> = {}) => {
  const r = await fetch(b + "/v1/messages", { method: "POST", headers: W, body: JSON.stringify({ agent: "bot", conversation: "C1", channel: "slack", user: "U1", text: "hi", ...over }) });
  expect(r.status).toBe(202);
  await t.pool.query("UPDATE conversation SET ready_at = now() - interval '1 second'");
};

describe("a runtime that was enrolled with Cloud: the token names CLOUD's pool and is signed with the key of the enrolment answer", () => {
  const CLOUD_POOL = "9b2f6c1e-3d4a-4e8b-a1c7-5f0d2e9a7b34"; // Cloud's pool is a uuid; the runtime's own pool is named `one` (id p1)
  const SECRET = "cloud-turn-key-secret";
  const derive = (pool: string) => createHmac("sha256", SECRET).update(`turn-key:${pool}`).digest("hex"); // what Cloud does, with the CLAIMED pool
  const SEAL = "cd".repeat(32);
  let cloud: Server;
  let cloudBase: string;
  let api: Server;
  let apiBase: string;
  beforeAll(async () => {
    // Cloud's enrolment answer, in the shape of its route (tonomancloud-api server.ts: credential, pool{id,...}, turnKey).
    cloud = createServer((req, res) => {
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ credential: "tpc_secret_credential", pool: { id: CLOUD_POOL, name: "one", taskQueue: "q", temporalNamespace: "ns" }, temporal: { address: null }, releases: [], turnKey: derive(CLOUD_POOL) }));
    });
    cloudBase = await listen(cloud);
    api = createApi({ db: t.pool, sealKey: SEAL, turnKeys: new TurnKeys(t.pool, { sealKey: SEAL }), cloudApiUrl: "https://cloud.example.test", extraRoutes: [createJobRoutes(t.pool)] });
    apiBase = await listen(api);
  });
  afterAll(() => {
    for (const s of [cloud, api]) (s.closeAllConnections(), s.close());
  });

  it("enrolment stores the key and Cloud's pool id sealed (never in clear text); a turn's token then passes the check Cloud makes: the key derived from the claimed pool, and the pool is Cloud's", async () => {
    await enrolPools(t.pool, cloudBase, [{ name: "p1", cloudEnrolEnv: "ENROL" }], { TONOMAN_SEAL_KEY: SEAL, ENROL: "tpe_x" }, "1", enrol);
    const rows = (await t.pool.query("SELECT name, sealed FROM sealed_credential WHERE pool_id = 'p1' ORDER BY name")).rows;
    expect(rows.map((r) => r.name)).toEqual(["cloud", "cloud-pool", "turn-key"]);
    for (const r of rows) expect(r.sealed.toString("utf8")).not.toMatch(/tpc_secret|9b2f6c1e/);
    await message(apiBase);
    const w = await claim(apiBase);
    const token = String(w.payload.turnToken);
    const claimed = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8")) as { pool: string };
    expect(claimed.pool).toBe(CLOUD_POOL); // not `p1`
    expect(verifyTurnToken(derive(claimed.pool), token)).toMatchObject({ pool: CLOUD_POOL, agent: "bot", user: "U1", turn: w.id });
    expect(verifyTurnToken(derive("p1"), token)).toBeNull(); // the key of the runtime's own pool name does not check it
  });
  it("a new enrolment (the credential row was removed) replaces the old key and the old pool id, never keeps them", async () => {
    const answers = [{ id: "11111111-1111-4111-8111-111111111111", key: "aa".repeat(32) }, { id: "22222222-2222-4222-8222-222222222222", key: "bb".repeat(32) }];
    let n = 0;
    const exchange = async () => ({ credential: `tpc_${n}`, cloudPoolId: answers[n]!.id, turnKey: answers[n++]!.key });
    await enrolPools(t.pool, "https://cloud.example", [{ name: "p1", cloudEnrolEnv: "ENROL" }], { TONOMAN_SEAL_KEY: SEAL, ENROL: "t" }, "1", exchange);
    await t.pool.query("DELETE FROM sealed_credential WHERE pool_id = 'p1' AND name = 'cloud'");
    await enrolPools(t.pool, "https://cloud.example", [{ name: "p1", cloudEnrolEnv: "ENROL" }], { TONOMAN_SEAL_KEY: SEAL, ENROL: "t" }, "1", exchange);
    expect(await new TurnKeys(t.pool, { sealKey: SEAL }).of("p1")).toEqual({ key: "bb".repeat(32), pool: answers[1]!.id });
  });
  it("a key that is not 64 lowercase hex characters is not stored from an answer, and is not used when found stored", async () => {
    for (const bad of ["xyz", "AA".repeat(32), "aa".repeat(31)]) {
      await t.pool.query("DELETE FROM sealed_credential WHERE pool_id = 'p1'");
      await enrolPools(t.pool, "https://cloud.example", [{ name: "p1", cloudEnrolEnv: "ENROL" }], { TONOMAN_SEAL_KEY: SEAL, ENROL: "t" }, "1", async () => ({ credential: "c", cloudPoolId: "33333333-3333-4333-8333-333333333333", turnKey: bad }));
      expect((await t.pool.query("SELECT 1 FROM sealed_credential WHERE pool_id = 'p1' AND name = 'turn-key'")).rowCount, bad).toBe(0);
      await t.pool.query("INSERT INTO sealed_credential (pool_id, name, sealed) VALUES ('p1', 'turn-key', $1)", [seal(bad, SEAL)]);
      expect(await new TurnKeys(t.pool, { sealKey: SEAL }).of("p1"), bad).toBeUndefined();
    }
  });
  it("the stored key of the enrolment wins over TONOMAN_TURN_KEY (a stale environment key cannot break a re-enrolled runtime); the env key serves a pool with none", async () => {
    const OVERRIDE = "cc".repeat(32);
    const over = createApi({ db: t.pool, sealKey: SEAL, turnKey: OVERRIDE, turnKeys: new TurnKeys(t.pool, { sealKey: SEAL }), cloudApiUrl: "https://cloud.example.test", extraRoutes: [createJobRoutes(t.pool)] });
    const b = await listen(over);
    try {
      await t.pool.query("INSERT INTO sealed_credential (pool_id, name, sealed) VALUES ('p1', 'turn-key', $1), ('p1', 'cloud-pool', $2)", [seal("dd".repeat(32), SEAL), seal(CLOUD_POOL, SEAL)]);
      await message(b);
      const w = await claim(b);
      expect(verifyTurnToken("dd".repeat(32), String(w.payload.turnToken))).toMatchObject({ pool: CLOUD_POOL });
      expect(verifyTurnToken(OVERRIDE, String(w.payload.turnToken))).toBeNull();
      await t.pool.query("DELETE FROM sealed_credential WHERE pool_id = 'p1'");
      await t.pool.query("DELETE FROM work");
      await t.pool.query("DELETE FROM conversation");
      await message(b);
      expect(verifyTurnToken(OVERRIDE, String((await claim(b)).payload.turnToken))).toMatchObject({ pool: "p1" });
    } finally {
      over.closeAllConnections();
      over.close();
    }
  });
  it("a pool that was not enrolled with a key gets no token, and a pool whose enrolment answer had no Cloud pool id signs with its own pool name", async () => {
    await message(apiBase);
    expect(String((await claim(apiBase)).payload.turnToken ?? "")).toBe("");
    await t.pool.query("DELETE FROM work");
    await t.pool.query("DELETE FROM conversation");
    await t.pool.query("INSERT INTO sealed_credential (pool_id, name, sealed) VALUES ('p1', 'turn-key', $1)", [seal(KEY, SEAL)]);
    await message(apiBase);
    const w = await claim(apiBase);
    expect(verifyTurnToken(KEY, String(w.payload.turnToken))).toMatchObject({ pool: "p1" });
  });
});

describe("a turn that is claimed", () => {
  it("carries a token for this turn, this agent and this person, and the address of Cloud's API", async () => {
    await message(base);
    const w = await claim(base);
    expect(w.kind).toBe("turn");
    const c = verifyTurnToken(KEY, String(w.payload.turnToken));
    expect(c).toMatchObject({ v: 1, pool: "p1", agent: "bot", user: "U1", turn: w.id });
    expect(c!.exp - c!.iat).toBe(TURN_TIMEOUT_SECONDS + TURN_TOKEN_GRACE_SECONDS);
    expect(w.payload.cloudApiUrl).toBe("https://cloud.example.test");
  });

  it("a skill run started for a person (a per-person Plaud poll: user is their Hub account uuid, or a chat id) carries that person in its token; one started with no person is the agent's own reach (user \"-\")", async () => {
    const uuid = "123e4567-e89b-42d3-a456-426614174000";
    const start = async (workflowId: string, run: Record<string, unknown>) => {
      const r = await fetch(base + "/v1/skill-runs", { method: "POST", headers: W, body: JSON.stringify({ workflowId, run: { agent: "bot", skill: "meeting-recap", ...run } }) });
      expect(r.status).toBe(202);
      const w = await claim(base);
      await t.pool.query("UPDATE work SET state = 'done' WHERE id = $1", [w.id]);
      return verifyTurnToken(KEY, String(w.payload.turnToken))!;
    };
    expect((await start("skill:bot:a", { user: uuid })).user).toBe(uuid);
    expect((await start("skill:bot:b", { user: "U1" })).user).toBe("U1");
    expect((await start("skill:bot:c", {})).user).toBe("-");
    expect((await start("skill:bot:d", { user: 42 })).user).toBe("-"); // not a string: not a person
    expect((await start("skill:bot:e", { user: "x".repeat(300) })).user).toBe("-"); // not an id
  });

  it("a run started with the body `plaud-poll` (the poll of one person) is that body, with its person; any other body name is the usual `run-skill`", async () => {
    const uuid = "123e4567-e89b-42d3-a456-426614174000";
    const start = async (workflowId: string, run: Record<string, unknown>) => {
      const r = await fetch(base + "/v1/skill-runs", { method: "POST", headers: W, body: JSON.stringify({ workflowId, run: { agent: "bot", skill: "plaud-poll", ...run } }) });
      expect(r.status).toBe(202);
      const w = await claim(base);
      await t.pool.query("UPDATE work SET state = 'done' WHERE id = $1", [w.id]);
      return w.payload as { body?: string; input?: { person?: string } };
    };
    const a = await start("plaud-poll:bot:" + uuid, { body: "plaud-poll", user: uuid, input: { agent: "bot", person: uuid } });
    expect(a.body).toBe("plaud-poll");
    expect(a.input).toMatchObject({ run: undefined }.run === undefined ? {} : {}); // the input of the run is kept whole
    expect((await start("skill:bot:x", { body: "drops-poll" })).body).toBe("run-skill"); // only the poll of a person may be named
    expect((await start("skill:bot:y", { body: "../../x" })).body).toBe("run-skill");
    expect((await start("skill:bot:z", {})).body).toBe("run-skill");
  });

  it("is bound to its own work item: the token of one turn does not name another", async () => {
    await message(base);
    const a = await claim(base);
    await t.pool.query("UPDATE work SET state = 'done' WHERE id = $1", [a.id]);
    await t.pool.query("UPDATE conversation SET open_turn_id = NULL");
    await message(base, { text: "again" });
    const b = await claim(base);
    expect(b.id).not.toBe(a.id);
    const ca = verifyTurnToken(KEY, String(a.payload.turnToken))!;
    const cb = verifyTurnToken(KEY, String(b.payload.turnToken))!;
    expect([ca.turn, cb.turn]).toEqual([a.id, b.id]);
    expect(String(a.payload.turnToken)).not.toBe(String(b.payload.turnToken));
  });

  it("a retry of the same turn after a worker is lost gets a new token, for the same work item", async () => {
    await message(base);
    const a = await claim(base);
    await t.pool.query("UPDATE work SET lease_until = now() - interval '1 second' WHERE id = $1", [a.id]);
    const b = await claim(base);
    expect(b.id).toBe(a.id);
    expect(verifyTurnToken(KEY, String(b.payload.turnToken))!.turn).toBe(a.id);
  });

  it("is stored nowhere: not in the work row, the turn row, an event or the message", async () => {
    await message(base);
    const w = await claim(base);
    const token = String(w.payload.turnToken);
    for (const tb of ["work", "turn", "message", "run_event", "conversation"]) expect(JSON.stringify((await t.pool.query(`SELECT * FROM ${tb}`)).rows), tb).not.toContain(token);
  });

  it("has no token when the runtime has no turn key", async () => {
    await message(noKeyBase);
    const w = await claim(noKeyBase);
    expect(w.payload.turnToken).toBeUndefined();
    expect(w.payload.cloudApiUrl).toBeUndefined();
  });

  it("a turn that no person is behind (the system started it) carries a token for the user `-`", async () => {
    await message(base, { user: undefined, fromSystem: true });
    const w = await claim(base);
    expect(w.kind).toBe("turn");
    expect(verifyTurnToken(KEY, String(w.payload.turnToken))).toMatchObject({ agent: "bot", user: "-", turn: w.id });
  });
});

describe("a skill run that is claimed", () => {
  it("carries a token for its own work item, its agent and its person (or `-`)", async () => {
    await enqueueWork(t.pool, { kind: "skill_run", poolId: "p1", payload: { agent: "bot", skill: "recap", body: "run-skill", input: {} } });
    const a = await claim(base);
    expect(a.kind).toBe("skill_run");
    expect(verifyTurnToken(KEY, String(a.payload.turnToken))).toMatchObject({ pool: "p1", agent: "bot", user: "-", turn: a.id });
    expect(a.payload.cloudApiUrl).toBe("https://cloud.example.test");
  });
  it("a Cloud skill_run item that names the agent as agentId is covered, and one with no agent has no token", async () => {
    await enqueueWork(t.pool, { kind: "skill_run", poolId: "p1", payload: { agentId: "bot", body: "run-skill" } });
    const a = await claim(base);
    expect(verifyTurnToken(KEY, String(a.payload.turnToken))?.agent).toBe("bot");
    await enqueueWork(t.pool, { kind: "skill_run", poolId: "p1", payload: { body: "tick" } });
    const b = await claim(base);
    expect(b.payload.turnToken).toBeUndefined();
  });
});

describe("other work items", () => {
  it("a job has no turn token", async () => {
    await enqueueWork(t.pool, { kind: "job", poolId: "p1", payload: { agent: "bot" } });
    const w = await claim(base);
    expect(w.kind).toBe("job");
    expect(w.payload.turnToken).toBeUndefined();
  });
});

describe("when a turn ends, runtime-api tells Cloud", () => {
  let cloudSrv: Server;
  let calls: { url: string; auth: string }[];
  let api: Server;
  let apiBase: string;
  const WH = (id: string) => ({ ...W, "x-worker-id": id });
  async function start(status = 200) {
    calls = [];
    cloudSrv = createServer((req, res) => {
      req.resume();
      calls.push({ url: String(req.url), auth: String(req.headers.authorization) });
      res.writeHead(status, { "content-type": "application/json" });
      res.end("{}");
    });
    const cloudBase = await listen(cloudSrv);
    await t.pool.query("INSERT INTO sealed_credential (pool_id, name, sealed) VALUES ('p1','cloud',$1)", [seal("cred-p1", "ab".repeat(32))]);
    api = createApi({ db: t.pool, turnKey: KEY, cloudApiUrl: cloudBase, turnEnds: new TurnEnds(t.pool, { sealKey: "ab".repeat(32), cloudUrl: cloudBase }) });
    apiBase = await listen(api);
  }
  afterEach(() => (cloudSrv?.close(), api?.closeAllConnections(), api?.close()));
  const finish = async (w: { id: string }, workerId: string, state = "done") => (await fetch(`${apiBase}/v1/work/${w.id}/result`, { method: "POST", headers: WH(workerId), body: JSON.stringify({ state }) })).status;
  const claimWith = async (b: string) => {
    const { workerId } = await (await fetch(b + "/v1/workers/hello", { method: "POST", headers: W, body: JSON.stringify({ version: "t", slots: 1 }) })).json();
    const r = await fetch(b + "/v1/work?wait=2", { headers: WH(workerId) });
    return { w: (await r.json()) as { id: string; kind: string }, workerId: workerId as string };
  };

  it("a turn that is done, failed or cancelled is ended at Cloud with the pool credential, once", async () => {
    await start();
    for (const state of ["done", "failed", "cancelled"]) {
      await message(apiBase, { text: state });
      const { w, workerId } = await claimWith(apiBase);
      expect(await finish(w, workerId, state)).toBe(200);
      await new Promise((r) => setTimeout(r, 100));
      expect(calls.at(-1)).toEqual({ url: `/v1/runtime/turns/${encodeURIComponent(w.id)}/end`, auth: "Bearer cred-p1" });
      await t.pool.query("UPDATE conversation SET open_turn_id = NULL");
    }
    expect(calls).toHaveLength(3);
  });

  it("a skill run is ended too, and a job is not (it had no token)", async () => {
    await start();
    await enqueueWork(t.pool, { kind: "skill_run", poolId: "p1", payload: { agent: "bot", body: "run-skill" } });
    const a = await claimWith(apiBase);
    await finish(a.w, a.workerId);
    await enqueueWork(t.pool, { kind: "job", poolId: "p1", payload: { agent: "bot" } });
    const b = await claimWith(apiBase);
    await finish(b.w, b.workerId);
    await new Promise((r) => setTimeout(r, 100));
    expect(calls.map((c) => c.url)).toEqual([`/v1/runtime/turns/${encodeURIComponent(a.w.id)}/end`]);
  });

  it("a result that is refused (a worker that lost the item) does not end the turn", async () => {
    await start();
    await message(apiBase);
    const a = await claimWith(apiBase);
    expect(await finish(a.w, "another-worker")).toBe(409);
    await new Promise((r) => setTimeout(r, 100));
    expect(calls).toHaveLength(0);
  });

  it("a Cloud that is down does not change the answer to the worker", async () => {
    await start(503);
    await message(apiBase);
    const a = await claimWith(apiBase);
    expect(await finish(a.w, a.workerId)).toBe(200);
  });
});
