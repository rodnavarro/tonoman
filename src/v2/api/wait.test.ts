import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { makeTestDb, type TestDb } from "../db/testdb";
import { createApi, hashToken, parseWait } from "./server";
import { createJobRoutes } from "../jobs/routes";
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 }); // these tests share one Postgres with the other test files and wait for real polls, so a busy machine needs room

describe("parseWait", () => {
  const w = (q: string) => parseWait(new URL("http://x/y" + q));
  it("is 0 when there is no wait", () => expect(w("")).toBe(0));
  it("takes a whole number from 0 to 30", () => {
    expect(w("?wait=0")).toBe(0);
    expect(w("?wait=7")).toBe(7);
    expect(w("?wait=30")).toBe(30);
  });
  it("refuses what is not a whole number from 0 to 30", () => {
    for (const bad of ["31", "-1", "abc", "1.5", "", "1e1", " 5", "0x10"]) expect(w(`?wait=${bad}`), bad).toBeNull();
  });
});

describe("the wait of a long poll", () => {
  let t: TestDb;
  let srv: Server;
  let base: string;
  const WORKER = { authorization: "Bearer w", "x-worker-id": "wid" };
  const APP = { authorization: "Bearer a" };
  beforeAll(async () => {
    t = await makeTestDb("wait");
    srv = createApi({ db: t.pool, extraRoutes: [createJobRoutes(t.pool)] });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    srv.closeAllConnections();
    srv.close();
    await t.drop();
  });
  beforeEach(async () => {
    for (const tb of ["job", "work", "worker", "agent", "pool"]) await t.pool.query(`DELETE FROM ${tb}`);
    await t.pool.query("INSERT INTO pool (id, name, token_hash, app_token_hash) VALUES ('p1','one',$1,$2)", [hashToken("w"), hashToken("a")]);
  });

  it("GET /v1/work answers 400 for a wait that is not a whole number from 0 to 30", async () => {
    for (const bad of ["31", "-1", "abc", "1.5"]) {
      const r = await fetch(`${base}/v1/work?wait=${bad}`, { headers: WORKER });
      expect(r.status, bad).toBe(400);
      expect((await r.json()).error.code).toBe("bad_request");
    }
    expect((await fetch(`${base}/v1/work?wait=0`, { headers: WORKER })).status).toBe(204);
  });

  it("GET /v1/jobs/:id answers 400 for a bad wait, before it looks for the job", async () => {
    for (const bad of ["31", "-1", "abc"]) expect((await fetch(`${base}/v1/jobs/nope?wait=${bad}`, { headers: APP })).status, bad).toBe(400);
    expect((await fetch(`${base}/v1/jobs/nope?wait=5`, { headers: APP })).status).toBe(404);
  });
});
