// A worker's turn and skill run have the gateway of their own work item while they run (src/worker/gatewayctx.ts), so a provider `gateway:<name>` of the Plaud recap reaches the runtime's gateway with
// that item's token and no key of the worker.
import { describe, it, expect } from "vitest";
import { makeHandler } from "./main";
import { currentGateway } from "../../worker/gatewayctx";
import type { TurnRuntime } from "./turns";
import type { SkillRuntime } from "./skills";
import type { WorkItem } from "./client";

const API = "http://tonoman-runtime-api:8080";
const ctx = () => ({ signal: new AbortController().signal, postEvents: async () => {} });

describe("the gateway of a work item", () => {
  it("a turn runs with the gateway of its item; one with no gateway token has none", async () => {
    const seen: unknown[] = [];
    const rt = {
      admit: async () => ({ admitted: true }),
      runTurn: async () => void seen.push(currentGateway()),
      postNotice: async () => {},
    } as unknown as TurnRuntime & SkillRuntime;
    const handler = makeHandler({ inference: "subscription", apiUrl: API }, rt);
    const item = (extra: object) => ({ id: "w1", kind: "turn", attempt: 1, lease_until: "", payload: { agent: "bot", conversation: "C1", channel: "slack", user: "U1", text: "hi", sessionKey: "k", resume: false, ...extra } }) as unknown as WorkItem;
    await handler(item({ gatewayToken: "w1.sig" }), ctx());
    await handler(item({}), ctx());
    expect(seen).toEqual([{ api: API, token: "w1.sig" }, undefined]);
  });
  it("a skill run runs with the gateway of its item", async () => {
    const seen: unknown[] = [];
    const rt = {
      skillActs: async () => {
        seen.push(currentGateway());
        throw new Error("stop here"); // the body is not the point; the context was read
      },
    } as unknown as TurnRuntime & SkillRuntime;
    const handler = makeHandler({ inference: "bedrock", apiUrl: API }, rt);
    const item = { id: "s1", kind: "skill_run", attempt: 1, lease_until: "", payload: { body: "plaud-poll", input: {}, gatewayToken: "s1.sig" } } as unknown as WorkItem;
    await handler(item, ctx());
    expect(seen).toEqual([{ api: API, token: "s1.sig" }]);
  });
});
