// A turn's claim carries how its agent thinks (Cloud's inference route, second-brain#613): the route and its model, and why a route cannot run. Never a key.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { makeTestDb, type TestDb } from "../db/testdb";
import { createApi, hashToken } from "./server";
import { ApiClient } from "../worker/client";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

let t: TestDb;
let srv: Server;
let base: string;
const TOKEN = "route-token";

beforeAll(async () => {
  t = await makeTestDb("turnroute");
  srv = createApi({ db: t.pool, gatewaySecret: "gw-secret", defaultModel: "us.anthropic.claude-haiku-4-5-20251001-v1:0" });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
});
afterAll(async () => {
  srv.closeAllConnections();
  srv.close();
  await t.drop();
});
beforeEach(async () => {
  for (const tb of ["run_event", "work", "worker", "agent", "pool"]) await t.pool.query(`DELETE FROM ${tb}`);
  await t.pool.query("INSERT INTO pool (id, name, token_hash) VALUES ('p1','one',$1)", [hashToken(TOKEN)]);
});

async function claimOf(agent: string, entry: Record<string, unknown>, source = "cloud") {
  await t.pool.query("INSERT INTO agent (id, pool_id, source, config) VALUES ($1,'p1',$2,$3)", [agent, source, JSON.stringify({ guid: agent, name: agent, channel: "slack", model: "sonnet", ...entry })]);
  // A turn is made from a message, as a channel makes it; the conversation is ready when its quiet time has passed.
  const sent = await fetch(base + "/v1/messages", { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ agent, conversation: "C1", channel: "slack", user: "U1", text: "hi" }) });
  expect(sent.status).toBeLessThan(300);
  await t.pool.query("UPDATE conversation SET ready_at = now() - interval '1 second'");
  const c = new ApiClient(base, TOKEN);
  await c.hello("t", 1);
  const item = await c.poll(2, new AbortController().signal);
  return item!.payload as Record<string, unknown>;
}

describe("INFERENCE-ROUTE: what a turn's claim says about the route", () => {
  it("an agent on Bedrock: the route, and the route's own model instead of the pool's default; a gateway token, and no key", async () => {
    const p = await claimOf("g-bed", { inferenceRoute: "bedrock", inferenceSettings: { region: "us-east-1" }, model: "us.anthropic.claude-sonnet-4-6" });
    expect(p).toMatchObject({ route: "bedrock", model: "us.anthropic.claude-sonnet-4-6" });
    expect(String(p.gatewayToken)).toMatch(/\./);
    expect(p.routeProblem).toBeUndefined();
    expect(JSON.stringify(p)).not.toMatch(/AKIA|sk-ant|secret-access/);
  });
  it("an agent whose roster says seat: the claim names the seat, so the worker uses its Claude login and not the pool's default (second-brain#628)", async () => {
    const p = await claimOf("g-seat", { inferenceRoute: "seat" });
    expect(p.route).toBe("seat");
    expect(p.routeProblem).toBeUndefined();
  });
  it("an agent with no route at all (an older Cloud) is the same as the seat", async () => {
    const none = await claimOf("g-none", {});
    expect(none.route).toBeUndefined();
    expect(none.routeProblem).toBeUndefined();
    expect(none).toMatchObject({ model: "us.anthropic.claude-haiku-4-5-20251001-v1:0" });
  });
  it("a route that cannot run yet carries the reason, so the person is told in words", async () => {
    const p = await claimOf("g-key", { inferenceRoute: "anthropic_key", inferenceSecretRefs: {}, model: "claude-sonnet-4-6" });
    expect(p).toMatchObject({ route: "anthropic_key", model: "claude-sonnet-4-6" });
    expect(String(p.routeProblem)).toMatch(/API key is not set/);
  });
  it("a file agent has no route", async () => {
    const p = await claimOf("g-file", { inferenceRoute: "bedrock", inferenceSettings: { region: "us-east-1" } }, "file");
    expect(p.route).toBeUndefined();
  });
});
