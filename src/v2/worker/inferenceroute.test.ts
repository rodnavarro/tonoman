import { describe, expect, it } from "vitest";
import { needsLogin, routeKeys, routeOf, routeProblem } from "./inferenceroute";

describe("INFERENCE-ROUTE: how an agent's turn reaches a model", () => {
  it("an agent with no route, or one this code does not know, is on the seat", () => {
    expect(routeOf({})).toBe("seat");
    expect(routeOf({ inference_route: null })).toBe("seat");
    expect(routeOf({ inference_route: "carrier-pigeon" })).toBe("seat");
    for (const r of ["seat", "bedrock", "anthropic_key", "endpoint"]) expect(routeOf({ inference_route: r })).toBe(r);
  });

  it("only the seat needs a login; the pool-wide switch still makes the seat ask nothing", () => {
    expect(needsLogin({})).toBe(true);
    expect(needsLogin({ inference_route: "seat" })).toBe(true);
    for (const r of ["bedrock", "anthropic_key", "endpoint"]) expect(needsLogin({ inference_route: r }), r).toBe(false);
    expect(needsLogin({ inference_route: "seat" }, true)).toBe(false);
    expect(needsLogin({ inference_route: "bedrock" }, false)).toBe(false);
  });

  it("the keys of a route are the refs the roster says are set, and a pair of AWS keys counts only whole", () => {
    expect(routeKeys({ inference_route: "anthropic_key", inference_secret_refs: { "api-key": "inference-api-key-A" } })).toEqual({ apiKey: "inference-api-key-A" });
    expect(routeKeys({ inference_route: "anthropic_key", inference_secret_refs: {} })).toEqual({});
    expect(routeKeys({ inference_route: "bedrock", inference_secret_refs: { "aws-access-key-id": "i", "aws-secret-access-key": "s" } })).toEqual({ awsAccessKeyId: "i", awsSecretAccessKey: "s" });
    expect(routeKeys({ inference_route: "bedrock", inference_secret_refs: { "aws-access-key-id": "i" } })).toEqual({});
    expect(routeKeys({ inference_route: "endpoint", inference_secret_refs: { key: "k" } })).toEqual({ endpointKey: "k" });
    expect(routeKeys({ inference_route: "seat", inference_secret_refs: { "api-key": "x" } })).toEqual({});
  });

  it("a route that cannot run yet says why, in words", () => {
    expect(routeProblem({})).toBeUndefined();
    expect(routeProblem({ inference_route: "anthropic_key", inference_secret_refs: {} })).toMatch(/API key is not set/);
    expect(routeProblem({ inference_route: "anthropic_key", inference_secret_refs: { "api-key": "r" } })).toBeUndefined();
    expect(routeProblem({ inference_route: "bedrock", inference_settings: { region: "us-east-1" } })).toBeUndefined();
    expect(routeProblem({ inference_route: "bedrock", inference_settings: {} })).toMatch(/region/);
    expect(routeProblem({ inference_route: "bedrock", inference_settings: { region: "us-east-1" }, inference_secret_refs: { "aws-access-key-id": "i" } })).toMatch(/half set/);
    expect(routeProblem({ inference_route: "endpoint", inference_settings: { url: "http://x.example" } })).toMatch(/endpoint URL/);
    expect(routeProblem({ inference_route: "endpoint", inference_settings: { url: "https://x.example" } })).toBeUndefined();
  });
});

import { inferenceFamily, routeProblemNotice } from "./inferenceroute";
describe("INFERENCE-ROUTE: the gateway family of a turn, and the words for a route that cannot run", () => {
  it("Bedrock uses the Bedrock path; an API key or an endpoint uses the Anthropic path; a named seat uses the Claude login whatever the pool is; no route keeps the pool's own", () => {
    expect(inferenceFamily("bedrock", "subscription")).toBe("bedrock");
    expect(inferenceFamily("anthropic_key", "bedrock")).toBe("anthropic");
    expect(inferenceFamily("endpoint", "subscription")).toBe("anthropic");
    expect(inferenceFamily("seat", "bedrock")).toBe("subscription");
    expect(inferenceFamily("seat", "anthropic")).toBe("subscription");
    for (const r of [undefined, null, "carrier-pigeon"]) {
      expect(inferenceFamily(r, "bedrock")).toBe("bedrock");
      expect(inferenceFamily(r, "subscription")).toBe("subscription");
    }
  });
  it("the notice is one plain sentence that says who can fix it and where, and never a command", () => {
    const t = routeProblemNotice("its Anthropic API key is not set.");
    expect(t).toContain("I can't answer yet: its Anthropic API key is not set.");
    expect(t).toContain("in the Hub");
    expect(t).not.toMatch(/!connect|`/);
  });
});
