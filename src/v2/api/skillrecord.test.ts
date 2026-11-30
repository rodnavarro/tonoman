// The record of one item of one Skill (docs/v2/contract.md, "Skill records"): the pool is the token's, and nothing
// that looks like a credential, or is large, is kept.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { makeTestDb, type TestDb } from "../db/testdb";
import { createApi, hashToken } from "./server";
import { MAX_RESULT_BYTES, openRecord, closeRecord, readRecord } from "../queue/skillrecord";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

let t: TestDb;
let srv: Server;
let base: string;
const A = { authorization: "Bearer worker-a", "content-type": "application/json" };
const B = { authorization: "Bearer worker-b", "content-type": "application/json" };

beforeAll(async () => {
  t = await makeTestDb("skillrecord");
  srv = createApi({ db: t.pool });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
});
afterAll(async () => {
  srv.closeAllConnections();
  srv.close();
  await t.drop();
});
beforeEach(async () => {
  for (const tb of ["skill_record", "work", "agent", "pool"]) await t.pool.query(`DELETE FROM ${tb}`);
  await t.pool.query("INSERT INTO pool (id, name, token_hash) VALUES ('pa','A',$1), ('pb','B',$2)", [hashToken("worker-a"), hashToken("worker-b")]);
  await t.pool.query(`INSERT INTO agent (id, pool_id, config) VALUES ('botA','pa','{"instructions":"x"}'), ('botB','pb','{"instructions":"x"}')`);
});

const item = { skill: "meeting-recap", itemKey: "rec-1" };
const open = (agent: string, h: Record<string, string>, extra: object = {}) => fetch(base + "/v1/skill-records", { method: "POST", headers: h, body: JSON.stringify({ agent, ...item, version: 1, ...extra }) });
const close = (agent: string, h: Record<string, string>, body: object) => fetch(base + "/v1/skill-records", { method: "PATCH", headers: h, body: JSON.stringify({ agent, ...item, ...body }) });
const read = (agent: string, h: Record<string, string>, extra = "") => fetch(base + `/v1/skill-records?agent=${agent}&skill=${item.skill}&itemKey=${item.itemKey}${extra}`, { headers: h });

describe("a record belongs to the pool of the token", () => {
  it("opens, reads, closes", async () => {
    expect((await open("botA", A)).status).toBe(200);
    expect(await (await read("botA", A)).json()).toMatchObject({ status: "running", attempts: 1 });
    expect((await close("botA", A, { status: "done", result: { summary: "filed" } })).status).toBe(200);
    expect(await (await read("botA", A)).json()).toMatchObject({ status: "done", result: { summary: "filed" } });
  });

  it("each open is a launch: attempts counts them and a failed record is running again", async () => {
    await open("botA", A);
    await close("botA", A, { status: "failed", error: "whisper down" });
    expect(await (await read("botA", A)).json()).toMatchObject({ status: "failed", error: "whisper down", attempts: 1 });
    await open("botA", A);
    expect(await (await read("botA", A)).json()).toMatchObject({ status: "running", attempts: 2 });
  });

  it("a copy of the Skill has its own record", async () => {
    await open("botA", A);
    await open("botA", A, { instance: "recap-2" });
    await close("botA", A, { status: "done", instance: "recap-2" });
    expect((await (await read("botA", A)).json()).status).toBe("running");
    expect((await (await read("botA", A, "&instance=recap-2")).json()).status).toBe("done");
  });

  it("another pool cannot open, close or read your record: its agent is unknown to it, and nothing changed", async () => {
    await open("botA", A);
    for (const r of [await open("botA", B), await close("botA", B, { status: "done" }), await read("botA", B)]) {
      expect(r.status).toBe(404);
      expect((await r.json()).error.code).toBe("unknown_agent");
    }
    expect(await (await read("botA", A)).json()).toMatchObject({ status: "running", attempts: 1 });
  });

  it("the same item of two agents in two pools are two records", async () => {
    await open("botA", A);
    await open("botB", B);
    await close("botB", B, { status: "done" });
    expect((await (await read("botA", A)).json()).status).toBe("running");
    expect((await t.pool.query("SELECT pool_id FROM skill_record ORDER BY pool_id")).rows.map((r) => r.pool_id)).toEqual(["pa", "pb"]);
  });

  it("the queries themselves name the pool: pool B cannot reach pool A's row even with A's agent name", async () => {
    const k = { agentId: "botA", skill: "meeting-recap", instance: "", itemKey: "rec-1" };
    await openRecord(t.pool, { poolId: "pa", ...k });
    expect(await readRecord(t.pool, { poolId: "pb", ...k })).toBeUndefined();
    expect(await closeRecord(t.pool, { poolId: "pb", ...k }, "done")).toBe(false);
    expect((await readRecord(t.pool, { poolId: "pa", ...k }))?.status).toBe("running");
  });

  it("closing a record that was never opened is 404, and reading one is 404", async () => {
    expect((await close("botA", A, { status: "done" })).status).toBe(404);
    expect((await read("botA", A)).status).toBe(404);
  });

  it("the app token of /v1/jobs is not a worker token", async () => {
    expect((await open("botA", { authorization: "Bearer nobody", "content-type": "application/json" })).status).toBe(401);
  });
});

describe("what a record keeps", () => {
  beforeEach(async () => void (await open("botA", A)));

  it("refuses a result larger than the limit, and keeps the old record", async () => {
    const r = await close("botA", A, { status: "done", result: { summary: "x".repeat(MAX_RESULT_BYTES) } });
    expect(r.status).toBe(400);
    expect((await r.json()).error.code).toBe("record_rejected");
    expect((await (await read("botA", A)).json()).status).toBe("running");
  });

  it("keeps ordinary prose that mentions a bearer, a key or a URL", async () => {
    const r = await close("botA", A, { status: "done", result: { summary: "The Bearer credentials-token-format section was reviewed. See https://example.com/page?a=1 and sk-learn notes." } });
    expect(r.status).toBe(200);
  });

  it.each([
    "The Bearer credentials-token-format section was reviewed.",
    "Send the header with the word Bearer and then the token.",
    "We use Bearer authentication for the API.",
    "Bearer authentication-scheme",
    "Bearer authentication-and-authorization-model",
    "Bearer long-hyphenated-description-of-the-format-section",
    "Bearer authenticationmechanismsection-of-the-guide was reviewed.",
    "Bearer in the middle of a sentence about authentication.",
    "Notes on sk-learn and https://example.com/a/b?x=1 are kept.",
  ])("keeps the prose %s", async (text) => {
    expect((await close("botA", A, { status: "done", result: { summary: text } })).status).toBe(200);
  });

  it("accepts a result just under the limit", async () => {
    expect((await close("botA", A, { status: "done", result: { summary: "x".repeat(MAX_RESULT_BYTES - 100) } })).status).toBe(200);
  });

  it.each([
    ["a Slack bot token", "xoxb-1234567890-abcdefghij"],
    ["a Slack app token", "xapp-1-A0123456789-abcdefghij"],
    ["an Anthropic key", "sk-ant-api03-abcdefghijkl"],
    ["a bearer header", "Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345"],
    ["a bearer token of 24 letters, no digit", "Authorization: Bearer abcdefghijklmnopqrstuvwx"],
    ["a bearer token of 40 mixed-case letters", "Bearer aBcDeFgHiJkLmNoPqRsTuVwXyZaBcDeFgHiJkLmN"],
    ["a base64url bearer token with a hyphen in the middle", "Bearer Kx9mQ2vL8nR4tY7uI1oP5aS3dF6gH0jK-zXcVbNm12"],
    ["a base64url bearer token with the hyphen at position 5", "Bearer Kx9m-Q2vL8nR4tY7uI1oP5aS3dF6gH0jKzXcVbNm12"],
    ["a bearer token with underscores", "Bearer aBcD_eFgH_iJkL_mNoP_qRsT_uVwX"],
    ["a private key", "-----BEGIN " + "RSA PRIVATE KEY-----"],
    ["a pool credential", "tpc_" + "a1B2c3D4e5F6g7H8i9"],
    ["an AWS access key id", "AKI" + "AIOSFODNN7EXAMPLE"],
    ["an AWS secret key", "aws_secret_access_key = " + "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"],
    ["an OpenAI-style key", "sk-" + "proj1234567890abcdefghij"],
    ["a GitHub fine-grained token", "github_pat_" + "11ABCDEFG0abcdefghijkl"],
    ["a Google API key", "AIza" + "SyA1234567890abcdefghijklmnopqrstuv"],
    ["a Stripe live key", "sk_live_" + "abcdefghij0123456789"],
    ["a Slack webhook", "https://hooks.slack.com/" + "services/T000/B000/xyz"],
    ["URL userinfo", "https://user:" + "pass@example.com/x"],
    ["an Azure SAS URL", "https://acct.blob.core.windows.net/c/f?sv=1&sig=" + "abcdefghij0123456789%2B"],
    ["a password field", '{"pass' + 'word": "hunter2"}'],
  ])("refuses %s in the result or in the error", async (_n, secret) => {
    const a = await close("botA", A, { status: "done", result: { summary: `see ${secret}` } });
    const b = await close("botA", A, { status: "failed", error: `failed with ${secret}` });
    expect([a.status, b.status]).toEqual([400, 400]);
    expect((await t.pool.query("SELECT status, error, result FROM skill_record")).rows[0]).toMatchObject({ status: "running", error: null, result: null });
  });
});
