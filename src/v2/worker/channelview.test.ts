import { describe, it, expect } from "vitest";
import { channelView, makeChannelScope } from "./channelview";
import type { Wired } from "../../worker/worker";
import type { Connector } from "../../core/contracts";

const conn = (name: string) => ({ name: () => name }) as unknown as Connector;
const wired = (own: Connector) => ({ cfg: { name: "a", channel: own.name() }, conn: own }) as unknown as Wired;

describe("the channel of a work item reaches the view", () => {
  const slack = conn("slack"), hub = conn("hub");
  it("inside scope(hub) a Slack agent answers through the Hub; inside scope(slack) and outside, through Slack", async () => {
    const cs = makeChannelScope((fn) => fn());
    const wired = cs.view(new Map([["a", wired_(slack)]]), { hub });
    expect(wired.get("a")!.conn).toBe(slack); // outside any scope
    expect(await cs.scope("hub", async () => wired.get("a")!.conn)).toBe(hub);
    expect(await cs.scope("slack", async () => wired.get("a")!.conn)).toBe(slack);
    expect(await cs.scope("hub", async () => cs.channel())).toBe("hub");
    expect(cs.channel()).toBeUndefined();
    expect(wired.get("a")!.conn).toBe(slack);
  });
  it("runs the item inside the work item's own scope", async () => {
    const order: string[] = [];
    const cs = makeChannelScope(async (fn) => (order.push("item scope"), fn()));
    await cs.scope("hub", async () => void order.push("body"));
    expect(order).toEqual(["item scope", "body"]);
  });
});
const wired_ = (own: Connector) => ({ cfg: { name: "a", channel: own.name() }, conn: own }) as unknown as Wired;

describe("the connector of a conversation", () => {
  const slack = conn("slack"), hub = conn("hub"), teams = conn("teams");
  const make = (agent: Wired, channel: string | undefined) => channelView(new Map([["a", agent]]), { hub }, () => channel);

  it("a Hub conversation of a Slack agent replies through the Hub", () => {
    expect(make(wired(slack), "hub").get("a")!.conn).toBe(hub);
  });
  it("a Slack conversation of the same agent replies through Slack", () => {
    expect(make(wired(slack), "slack").get("a")!.conn).toBe(slack);
  });
  it("a Teams conversation of a Teams agent replies through Teams, and a Hub one through the Hub", () => {
    expect(make(wired(teams), "teams").get("a")!.conn).toBe(teams);
    expect(make(wired(teams), "hub").get("a")!.conn).toBe(hub);
  });
  it("outside a work item, or for a channel the agent has no connector for, it keeps its own", () => {
    expect(make(wired(slack), undefined).get("a")!.conn).toBe(slack);
    expect(make(wired(slack), "teams").get("a")!.conn).toBe(slack);
  });
  it("keeps the rest of the agent as it is, and an unknown agent stays unknown", () => {
    const w = wired(slack);
    const v = make(w, "hub");
    expect(v.get("a")!.cfg).toBe(w.cfg);
    expect(v.get("nobody")).toBeUndefined();
  });
});
