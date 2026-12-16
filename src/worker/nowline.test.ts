// #567: the agent is told what time it is, in its own zone, on every turn. Without it the harness took "today" from the machine's clock (UTC):
// late in the evening in the Americas the agent called the next day "today", and that day's figures "yesterday".
import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { contextNote, nowLine } from "./secondbrain";
import { knownZone } from "../core/timezone";
import { createTurnNote } from "../v2/worker/turnnote";
import { Runner } from "../harness/claudecode";
import type { AgentConfig } from "../config";

// 04:35 UTC on Dec 16 is still 11:35 PM on Dec 15 in New York.
const LATE = new Date("2026-12-16T04:35:00Z");

describe("the clock line", () => {
  it("says the agent's local date and time, the zone's name and its IANA id, and what 'today' means", () => {
    const line = nowLine("America/New_York", LATE);
    expect(line).toContain("12/15/2026");
    expect(line).toContain("11:35 PM");
    expect(line).toContain("Tue");
    expect(line).toContain("America/New_York");
    expect(line).not.toContain("12/16");
    expect(line).toMatch(/"Today" means that date there/);
  });

  it("UTC is said as UTC; an unknown zone, an offset or free text gives no line at all", () => {
    expect(nowLine("UTC", LATE)).toContain("12/16/2026");
    for (const z of ["", undefined, "Mars/Olympus", "+05:00", "EST; drop table", "America/New_York/../x"]) expect(nowLine(z as string, LATE)).toBe("");
    expect(knownZone("America/New_York")).toBe(true);
    expect(knownZone("+05:00")).toBe(false);
  });

  it("is in the note of a turn with no tools (MCP-only), of a turn with tools, and of one with no brains", () => {
    const noTools = contextNote([], "America/New_York", [], "Ana", true, { zoneOf: "tenant", withTools: false, now: LATE });
    expect(noTools).toContain("Your name is Ana");
    expect(noTools).toContain("12/15/2026");
    const withTools = contextNote([], "America/New_York", [], "Ana", true, { zoneOf: "tenant", now: LATE });
    expect(withTools).toContain("12/15/2026");
    expect(withTools).toContain("The organization's time zone is America/New_York.");
    const bare = contextNote([], "America/New_York", [], "Ana", false, { now: LATE });
    expect(bare).toContain("12/15/2026");
  });

  it("through the v2 turn note, an MCP-only turn (no tonoman tool) is told the time too", async () => {
    const note = createTurnNote({
      allowed: () => () => false,
      token: () => "tt1.TOKEN",
      connections: { list: async () => [] },
      vaultNote: async () => "VAULT BLOCK",
      describeSkill: () => undefined,
    } as never);
    const text = await note({ name: "g-ana", displayName: "Ana", timezone: "America/New_York", skills: [], secondbrain: [] } as unknown as AgentConfig);
    expect(text).toMatch(/It is now .+ \(America\/New_York\)\. "Today" means that date there/);
    expect(text).not.toContain("VAULT BLOCK");
  });
});

describe("the harness runs in the agent's zone", () => {
  const tmp = mkdtempSync(path.join(tmpdir(), "nowline-"));
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));
  // A stand-in for the harness program: writes the environment it was started with, then answers.
  const fake = path.join(tmp, "fake.cjs");
  writeFileSync(fake, 'require("fs").writeFileSync(process.argv[2], JSON.stringify(process.env));process.stdin.resume();process.stdin.on("end",()=>process.stdout.write(JSON.stringify({type:"result",subtype:"success",result:"ok"})+"\\n"));');
  const envOf = async (req: Record<string, unknown>, name: string) => {
    const out = path.join(tmp, name);
    const r = new Runner({ local: true, closedShell: true, bin: process.execPath, binArgs: [fake, out], cwd: tmp });
    for await (const _ of r.run({ prompt: "hello", cwd: tmp, ...req } as never)) void _;
    return JSON.parse(readFileSync(out, "utf8")) as Record<string, string>;
  };

  it("TZ is the agent's zone when the request carries one, so Claude Code's own date is the agent's", async () => {
    expect((await envOf({ timezone: "America/New_York" }, "ny.json")).TZ).toBe("America/New_York");
  });

  it("a zone that is not a known IANA name sets nothing", async () => {
    expect((await envOf({ timezone: "EST; rm -rf /" }, "bad.json")).TZ).toBe(process.env.TZ);
  });
});
