// #699: which tool failures are the platform's (the person gets one fixed line and the team is told) and which are the tool's own answer.
import { describe, it, expect } from "vitest";
import { platformCause } from "./platformfailure";
import { ToolTracker } from "../v2/worker/trace";

describe("the platform's failures, one row per cause", () => {
  it("a permission the run was not given", () => {
    expect(platformCause("mcp__store__top_sellers", "Claude requested permissions to use mcp__store__top_sellers, but you haven't granted it yet.", true)).toBe("permission");
  });
  it("no login", () => {
    expect(platformCause("mcp__store__x", "Not logged in · Please run /login", true)).toBe("no_login");
    expect(platformCause("mcp__store__x", "authentication_error: OAuth token has expired", true)).toBe("no_login");
  });
  it("a tool server that cannot be reached or timed out (an MCP tool only)", () => {
    expect(platformCause("mcp__store__x", "MCP error -32001: Request timed out", true)).toBe("unreachable");
    expect(platformCause("mcp__store__x", "fetch failed: connect ECONNREFUSED 10.0.0.1:3000", true)).toBe("unreachable");
    expect(platformCause("Read", "the operation timed out", true)).toBeUndefined();
  });
  it("a tool that ran and says it has no data is the model's to explain, and so is any other error of the tool's own", () => {
    expect(platformCause("mcp__store__x", "No sales in that week.", false)).toBeUndefined();
    expect(platformCause("mcp__store__x", "Invalid date: 2026-13-01", true)).toBeUndefined();
    expect(platformCause("mcp__store__x", null, true)).toBeUndefined();
  });
});

describe("the turn's tracker keeps the first platform failure", () => {
  it("from the stream: the tool and the cause", () => {
    const t = new ToolTracker({ emit: () => {} } as never);
    t.feed(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "c1", name: "mcp__store__books", input: {} }] } }));
    t.feed(JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "c1", is_error: true, content: "Claude requested permissions to use mcp__store__books, but you haven't granted it yet." }] } }));
    expect(t.platformFailure).toMatchObject({ cause: "permission", tool: "mcp__store__books" });
  });
  it("a tool that answered is no failure", () => {
    const t = new ToolTracker({ emit: () => {} } as never);
    t.feed(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "c1", name: "mcp__store__books", input: {} }] } }));
    t.feed(JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "c1", content: "Aug: 161,000" }] } }));
    expect(t.platformFailure).toBeUndefined();
  });

  it("blocked only when no MCP call answered: all refused -> blocked; one refused and one answered -> not blocked, the cause still kept", () => {
    const call = (t: ToolTracker, id: string, tool: string, result: { is_error?: boolean; content: string }) => {
      t.feed(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id, name: tool, input: {} }] } }));
      t.feed(JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, ...result }] } }));
    };
    const refused = { is_error: true, content: "Claude requested permissions to use mcp__store__a, but you haven't granted it yet." };
    const all = new ToolTracker({ emit: () => {} } as never);
    call(all, "1", "mcp__store__a", refused);
    call(all, "2", "mcp__store__b", refused);
    expect(all.platformBlocked).toBe(true);
    const mixed = new ToolTracker({ emit: () => {} } as never);
    call(mixed, "1", "mcp__store__a", refused);
    call(mixed, "2", "mcp__store__b", { content: "Aug: 161,000" });
    expect(mixed.platformBlocked).toBe(false);
    expect(mixed.platformFailure).toMatchObject({ cause: "permission", tool: "mcp__store__a" });
  });
});
