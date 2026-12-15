// The gateway route of an agent, from its roster entry and the values Cloud resolved (second-brain#613). No key value is ever in a log or a record.
import { describe, expect, it } from "vitest";
import { gatewayRouteOf, keyRefsOf, routeOfWork, turnRouteOf } from "./route";

const A = "agent-1";
const refs = (o: Record<string, string>) => new Map(Object.entries(o));

describe("INFERENCE-ROUTE: the gateway route of a roster entry", () => {
  it("the seat, and an entry with no route, have no route of their own: the pool's settings stay", () => {
    expect(gatewayRouteOf({}, refs({}))).toBeUndefined();
    expect(gatewayRouteOf({ inferenceRoute: "seat" }, refs({}))).toBeUndefined();
    expect(gatewayRouteOf({ inferenceRoute: "carrier-pigeon" }, refs({}))).toBeUndefined();
  });
  it("Bedrock takes the route's region, with the runtime's role when it has no keys", () => {
    expect(gatewayRouteOf({ inferenceRoute: "bedrock", inferenceSettings: { region: "eu-west-1" } }, refs({}))).toEqual({ kind: "bedrock", region: "eu-west-1" });
  });
  it("Bedrock with keys takes them, from the values Cloud resolved; keys that were not resolved make a route that says so", () => {
    const entry = { inferenceRoute: "bedrock", inferenceSettings: { region: "us-east-1" }, inferenceSecretRefs: { "aws-access-key-id": "i", "aws-secret-access-key": "s" } };
    expect(gatewayRouteOf(entry, refs({ "registry:i": "AKIAX", "registry:s": "sec" }))).toEqual({ kind: "bedrock", region: "us-east-1", credentials: { accessKeyId: "AKIAX", secretAccessKey: "sec" } });
    const lost = gatewayRouteOf(entry, refs({ "registry:i": "AKIAX" }));
    expect(lost).toMatchObject({ kind: "refused" });
    expect(JSON.stringify(lost)).not.toContain("AKIAX");
  });
  it("an Anthropic key route takes the key; with no ref, or a ref Cloud did not resolve, it says so", () => {
    expect(gatewayRouteOf({ inferenceRoute: "anthropic_key", inferenceSecretRefs: { "api-key": "k" } }, refs({ "registry:k": "sk-1" }))).toEqual({ kind: "anthropic", apiKey: "sk-1" });
    expect(gatewayRouteOf({ inferenceRoute: "anthropic_key", inferenceSecretRefs: {} }, refs({}))).toMatchObject({ kind: "refused", why: expect.stringMatching(/API key is not set/) });
    expect(gatewayRouteOf({ inferenceRoute: "anthropic_key", inferenceSecretRefs: { "api-key": "k" } }, refs({}))).toMatchObject({ kind: "refused", why: expect.stringMatching(/could not be read/) });
  });
  it("an endpoint takes its https URL and its key when it has one", () => {
    expect(gatewayRouteOf({ inferenceRoute: "endpoint", inferenceSettings: { url: "https://llm.example.com" } }, refs({}))).toEqual({ kind: "endpoint", url: "https://llm.example.com" });
    expect(gatewayRouteOf({ inferenceRoute: "endpoint", inferenceSettings: { url: "https://llm.example.com" }, inferenceSecretRefs: { key: "e" } }, refs({ "registry:e": "k" }))).toEqual({ kind: "endpoint", url: "https://llm.example.com", key: "k" });
    expect(gatewayRouteOf({ inferenceRoute: "endpoint", inferenceSettings: { url: "http://llm.example.com" } }, refs({}))).toMatchObject({ kind: "refused" });
  });
  it("only the refs of the current route are asked for, as registry names", () => {
    expect(keyRefsOf({ inferenceRoute: "anthropic_key", inferenceSecretRefs: { "api-key": "k", key: "stale" } })).toEqual(["registry:k"]);
    expect(keyRefsOf({ inferenceRoute: "seat", inferenceSecretRefs: { "api-key": "k" } })).toEqual([]);
    expect(keyRefsOf({ inferenceRoute: "bedrock", inferenceSecretRefs: { "aws-access-key-id": "i" } })).toEqual([]); // half a pair is no pair
  });
});

/** A database that answers the two reads of a work item's route. */
const db = (work: { pool_id: string; agent: string | null } | undefined, agent: { source: string; config: unknown } | undefined) =>
  ({ query: async (sql: string) => ({ rows: sql.includes("FROM work") ? (work ? [work] : []) : agent ? [agent] : [] }) }) as never;

describe("INFERENCE-ROUTE: the route of a work item (runtime-api)", () => {
  const cfg = { inferenceRoute: "anthropic_key", inferenceSecretRefs: { "api-key": "k" }, model: "claude-sonnet-4-6" };
  it("reads the keys of the route from Cloud for the agent of the work item, in its pool", async () => {
    const asked: unknown[] = [];
    const route = routeOfWork(db({ pool_id: "p1", agent: A }, { source: "cloud", config: cfg }), { valuesOf: async (...a: unknown[]) => (asked.push(a), refs({ "registry:k": "sk-1" })) } as never);
    expect(await route("w1")).toEqual({ kind: "anthropic", apiKey: "sk-1" });
    expect(asked).toEqual([["p1", A, ["registry:k"]]]);
  });
  it("asks Cloud for nothing on the seat, for a file agent, or for a work item with no agent", async () => {
    let asked = 0;
    const r = { valuesOf: async () => (asked++, new Map()) } as never;
    expect(await routeOfWork(db({ pool_id: "p1", agent: A }, { source: "cloud", config: { inferenceRoute: "seat" } }), r)("w")).toBeUndefined();
    expect(await routeOfWork(db({ pool_id: "p1", agent: A }, { source: "file", config: cfg }), r)("w")).toBeUndefined();
    expect(await routeOfWork(db({ pool_id: "p1", agent: null }, undefined), r)("w")).toBeUndefined();
    expect(await routeOfWork(db(undefined, undefined), r)("w")).toBeUndefined();
    expect(asked).toBe(0);
  });
  it("a claim carries the route and its model for a turn, and why a route cannot run, and only the seat's name for a seat the roster names (second-brain#628)", async () => {
    expect(await turnRouteOf(db({ pool_id: "p1", agent: A }, { source: "cloud", config: cfg }), "w")).toEqual({ route: "anthropic_key", model: "claude-sonnet-4-6" });
    expect(await turnRouteOf(db({ pool_id: "p1", agent: A }, { source: "cloud", config: { ...cfg, inferenceSecretRefs: {} } }), "w")).toMatchObject({ route: "anthropic_key", routeProblem: expect.stringMatching(/not set/) });
    expect(await turnRouteOf(db({ pool_id: "p1", agent: A }, { source: "cloud", config: { inferenceRoute: "seat", model: "sonnet" } }), "w")).toEqual({ route: "seat" });
  });
});

describe("the claim carries the address of the Hub's sign-in page (second-brain#626), for the seat's failure reply", () => {
  it("an https address is carried, on the seat and on a route; anything else is not", async () => {
    const url = "https://hub.example/acme/agents/agent-1/sign-in";
    expect(await turnRouteOf(db({ pool_id: "p1", agent: A }, { source: "cloud", config: { inferenceRoute: "seat", signInUrl: url } }), "w")).toEqual({ route: "seat", signInUrl: url });
    expect(await turnRouteOf(db({ pool_id: "p1", agent: A }, { source: "cloud", config: { inferenceRoute: "bedrock", inferenceSettings: { region: "us-east-1" }, model: "m", signInUrl: url } }), "w")).toMatchObject({ route: "bedrock", signInUrl: url });
    expect(await turnRouteOf(db({ pool_id: "p1", agent: A }, { source: "cloud", config: { signInUrl: "http://hub.example/x" } }), "w")).toEqual({});
    expect(await turnRouteOf(db({ pool_id: "p1", agent: A }, { source: "cloud", config: { signInUrl: "javascript:alert(1)" } }), "w")).toEqual({});
  });
});
