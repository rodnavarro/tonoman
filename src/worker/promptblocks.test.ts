// second-brain#630: ONE rule for a turn's prompt. A block is shown only if the tool it speaks of is allowed in that turn; a turn that may
// only use its MCP servers is told nothing of the `tonoman` command, the vaults (not even their names), the person's accounts or the skills.
import { describe, it, expect } from "vitest";
import { promptBlocks, ALL_TOOLS } from "./promptblocks";
import { createTurnNote } from "../v2/worker/turnnote";
import { turnPromptTools } from "../v2/worker/runtime";
import type { AgentConfig } from "../config";

describe("the rule", () => {
  it("a block is shown only if its tool is allowed; a block with no tool always is; a block not shown is never made", async () => {
    const made: string[] = [];
    const blocks = [
      { make: () => (made.push("name"), "NAME") },
      { needs: "tonoman" as const, make: () => (made.push("vaults"), "VAULTS") },
      { make: () => "" },
    ];
    expect(await promptBlocks(blocks, ALL_TOOLS)).toEqual(["NAME", "VAULTS"]);
    made.length = 0;
    expect(await promptBlocks(blocks, () => false)).toEqual(["NAME"]);
    expect(made).toEqual(["name"]);
  });
});

describe("the context note of an MCP-only turn", () => {
  const cfg = { name: "g-1", displayName: "Nova", timezone: "America/Chicago", skills: [{ name: "voice-flow" }], secondbrain: [{ id: "v-1" }] } as unknown as AgentConfig;
  const make = (allowed?: () => (t: "tonoman") => boolean) => {
    const asked: string[] = [];
    const note = createTurnNote({
      token: () => "tt1.TOKEN",
      connections: { list: async (_t: string, kind: string) => (asked.push(kind), [{ kind: "google", alias: "work", label: "Work calendar", scope: "mine", status: "connected" }]) },
      vaultNote: async () => (asked.push("vaults"), "Vaults you can reach: VAULT-ONE, VAULT-TWO. Start with `tonoman vault list`."),
      describeSkill: () => "a skill line",
      ...(allowed ? { allowed } : {}),
    });
    return { note, asked };
  };

  it("keeps the name and the clock; has no vaults block, no vault names, no accounts, no skills, no tonoman; asks Cloud for none of them", async () => {
    const { note, asked } = make(() => () => false);
    const text = await note(cfg);
    expect(text).toMatch(/Your name is Nova/);
    expect(text).toContain("America/Chicago");
    for (const gone of ["VAULT-ONE", "VAULT-TWO", "tonoman", "Work calendar", "accounts", "a skill line", "brains"]) expect(text, gone).not.toContain(gone);
    expect(asked).toEqual([]);
  });

  it("a normal turn is unchanged: the vaults block, the accounts and the skills are there", async () => {
    const { note, asked } = make();
    const text = await note(cfg);
    expect(text).toContain("VAULT-ONE");
    expect(text).toContain("google/work (Work calendar)");
    expect(asked).toContain("vaults");
  });
});

describe("which tools a v2 turn allows", () => {
  it("a turn outside an MCP-only scope allows `tonoman` (an MCP-only scope is made, and tested, in turnmcp.ts)", () => {
    expect(turnPromptTools()("tonoman")).toBe(true);
  });
});
