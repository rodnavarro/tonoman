// The worker's route to an agent's Claude login kept sealed in Cloud (`GET`/`PUT /v1/logins/:agent`, cloud/logins.ts). runtime-api passes the
// value through with the pool's own credential: only for an agent of the worker's pool, and the value is never in an answer that is not the GET.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { makeTestDb, type TestDb } from "../db/testdb";
import { createApi, hashToken } from "./server";
import { CloudError } from "../cloud/client";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const VALUE = '{"claudeAiOauth":{"accessToken":"secret-access","refreshToken":"secret-refresh"}}';
const W = { authorization: "Bearer worker-token", "content-type": "application/json" };

/** Cloud, as runtime-api's CloudLogins would reach it: a map by pool, agent and person, and what it was asked. */
const cloud = {
  kept: new Map<string, string>(),
  calls: [] as string[],
  fail: undefined as Error | undefined,
  noCredential: false,
  async get(poolId: string, agent: string, person?: string) {
    cloud.calls.push(`get ${poolId} ${agent} ${person ?? ""}`);
    if (cloud.fail) throw cloud.fail;
    return cloud.kept.get(`${poolId}/${agent}/${person ?? ""}`) ?? null;
  },
  async authState(poolId: string, agent: string, state: string, provider: string, person?: string) {
    cloud.calls.push(`auth-state ${poolId} ${agent} ${state} ${provider} ${person ?? ""}`);
    if (cloud.fail) throw cloud.fail;
    return !cloud.noCredential;
  },
  async alert(poolId: string, agent: string, a: { cause: string; tool: string; detail: string }) {
    cloud.calls.push(`alert ${poolId} ${agent} ${a.cause} ${a.tool} ${a.detail}`);
    if (cloud.fail) throw cloud.fail;
    return !cloud.noCredential;
  },
  async put(poolId: string, agent: string, person: string | undefined, value: string) {
    cloud.calls.push(`put ${poolId} ${agent} ${person ?? ""}`);
    if (cloud.fail) throw cloud.fail;
    if (cloud.noCredential) return false;
    cloud.kept.set(`${poolId}/${agent}/${person ?? ""}`, value);
    return true;
  },
};

let t: TestDb;
let srv: Server;
let bare: Server;
let base: string;
let bareBase: string;
const listen = async (s: Server) => {
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
};

beforeAll(async () => {
  t = await makeTestDb("logins");
  srv = createApi({ db: t.pool, logins: cloud });
  bare = createApi({ db: t.pool }); // a runtime with no Cloud
  base = await listen(srv);
  bareBase = await listen(bare);
});
afterAll(async () => {
  for (const s of [srv, bare]) {
    s.closeAllConnections();
    s.close();
  }
  await t.drop();
});
beforeEach(async () => {
  cloud.kept.clear();
  cloud.calls = [];
  cloud.fail = undefined;
  cloud.noCredential = false;
  for (const tb of ["agent", "pool"]) await t.pool.query(`DELETE FROM ${tb}`);
  await t.pool.query("INSERT INTO pool (id, name, token_hash, app_token_hash) VALUES ('p1','one',$1,$2), ('p2','two',$3,$4)", [
    hashToken("worker-token"),
    hashToken("app-token"),
    hashToken("worker-token-2"),
    hashToken("app-token-2"),
  ]);
  await t.pool.query(`INSERT INTO agent (id, pool_id, config, enabled) VALUES ('a1','p1','{"instructions":"x"}',true), ('other','p2','{"instructions":"x"}',true)`);
});

const get = (path: string, b = base) => fetch(b + path, { headers: W });
const put = (path: string, body: unknown, b = base) => fetch(b + path, { method: "PUT", headers: W, body: JSON.stringify(body) });

describe("an agent's Claude login, through runtime-api", () => {
  it("none stored: 404 no_login; stored: the PUT answers without the value, and the GET gives it back", async () => {
    const none = await get("/v1/logins/a1");
    expect(none.status).toBe(404);
    expect((await none.json()).error.code).toBe("no_login");

    const p = await put("/v1/logins/a1", { value: VALUE });
    expect(p.status).toBe(200);
    const pt = await p.text();
    expect(JSON.parse(pt)).toEqual({ stored: true });
    expect(pt).not.toContain("secret-");

    const g = await get("/v1/logins/a1");
    expect(g.status).toBe(200);
    expect(await g.json()).toEqual({ value: VALUE });
  });

  it("the pool is the worker token's, never asked of the caller; a person is passed as given", async () => {
    await put("/v1/logins/a1?person=29abc", { value: VALUE });
    expect(cloud.calls).toEqual(["put p1 a1 29abc"]);
    expect(cloud.kept.get("p1/a1/29abc")).toBe(VALUE);
    expect(cloud.kept.has("p1/a1/")).toBe(false); // the agent's own login is not the person's
  });

  it("another pool's agent, or an unknown one: 404 unknown_agent, and Cloud is never asked", async () => {
    for (const agent of ["other", "nobody"]) {
      expect((await get(`/v1/logins/${agent}`)).status).toBe(404);
      const r = await put(`/v1/logins/${agent}`, { value: VALUE });
      expect(r.status).toBe(404);
      expect((await r.json()).error.code).toBe("unknown_agent");
    }
    expect(cloud.calls).toEqual([]);
  });

  it("a person that is not letters, digits, _ or - is refused (400), as a raw Teams id would be", async () => {
    const r = await put(`/v1/logins/a1?person=${encodeURIComponent("29:abc")}`, { value: VALUE });
    expect(r.status).toBe(400);
    expect(cloud.calls).toEqual([]);
  });

  it("no value, an empty one, or one over 64 KiB is refused (400)", async () => {
    for (const body of [{}, { value: "" }, { value: 5 }, { value: "x".repeat(64 * 1024 + 1) }]) expect((await put("/v1/logins/a1", body)).status).toBe(400);
    expect(cloud.calls).toEqual([]);
    expect((await put("/v1/logins/a1", { value: "x".repeat(64 * 1024) })).status).toBe(200);
  });

  it("a runtime with no Cloud keeps none (404 no_logins); a pool with no Cloud credential stores nothing (404 no_logins)", async () => {
    const r = await get("/v1/logins/a1", bareBase);
    expect(r.status).toBe(404);
    expect((await r.json()).error.code).toBe("no_logins");
    cloud.noCredential = true;
    const p = await put("/v1/logins/a1", { value: VALUE });
    expect(p.status).toBe(404);
    expect((await p.json()).error.code).toBe("no_logins");
  });

  it("Cloud failing is 502 with its status only, and the value is not in the answer", async () => {
    cloud.fail = new CloudError(500, "PUT /v1/runtime/agents/a1/logins");
    const r = await put("/v1/logins/a1", { value: VALUE });
    expect(r.status).toBe(502);
    const text = await r.text();
    expect(text).toContain("500");
    expect(text).not.toContain("secret-");
    cloud.fail = new Error(VALUE); // even an error that carries the value only gives its name
    expect(await (await get("/v1/logins/a1")).text()).not.toContain("secret-");
  });
});

const post = (path: string, body: unknown, b = base) => fetch(b + path, { method: "POST", headers: W, body: JSON.stringify(body) });

describe("the login state and a turn's platform failure, told to Cloud through runtime-api (#698, #699)", () => {
  it("auth-state and alerts for an agent of the worker's pool are passed on with the pool, and answer told", async () => {
    let r = await post("/v1/auth-state/a1", { state: "ok", provider: "claude" });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ told: true });
    r = await post("/v1/alerts/a1", { cause: "permission", tool: "mcp__store__x", detail: "refused" });
    expect(r.status).toBe(200);
    expect(cloud.calls).toEqual(["auth-state p1 a1 ok claude ", "alert p1 a1 permission mcp__store__x refused"]);
  });

  it("another pool's agent or an unknown one: 404 unknown_agent, Cloud never asked", async () => {
    for (const agent of ["other", "nobody"]) {
      expect((await post(`/v1/auth-state/${agent}`, { state: "ok", provider: "claude" })).status).toBe(404);
      expect((await post(`/v1/alerts/${agent}`, { cause: "permission", tool: "t" })).status).toBe(404);
    }
    expect(cloud.calls).toEqual([]);
  });

  it("a bad body is 400: an unknown state or provider, a missing cause or tool", async () => {
    for (const body of [{ state: "fine", provider: "claude" }, { state: "ok", provider: "x" }, { state: "ok", provider: "claude", person: 5 }]) {
      expect((await post("/v1/auth-state/a1", body)).status).toBe(400);
    }
    for (const body of [{ tool: "t" }, { cause: "permission" }, { cause: "permission", tool: "t", detail: 5 }]) expect((await post("/v1/alerts/a1", body)).status).toBe(400);
    expect(cloud.calls).toEqual([]);
  });

  it("no Cloud: 404 no_cloud; Cloud failing: 502 with its status only", async () => {
    expect((await post("/v1/alerts/a1", { cause: "permission", tool: "t" }, bareBase)).status).toBe(404);
    cloud.fail = new CloudError(404, "POST /v1/runtime/agents/a1/alerts");
    const r = await post("/v1/alerts/a1", { cause: "permission", tool: "t" });
    expect(r.status).toBe(502);
    expect(await r.text()).toContain("404");
  });
});
