// #699: the footer and the run's record name the model the run STARTED with (Claude Code's `system init`), not the one with the most tokens in
// `modelUsage`. An Opus run (after `/model opus`) whose modelUsage also listed Sonnet with more tokens was shown as "Sonnet 5.5". And a run through
// the gateway (Bedrock, a key) used no Claude login, so it has no 5h/7d windows to show.
import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { Runner, initModelOf, usageOfRun } from "./claudecode";
import { withHarnessEnv } from "./turnharnessenv";
import { renderSmall } from "../statusline";
import type { TurnEvent, TurnUsage } from "../core/contracts";

const tmp = mkdtempSync(path.join(tmpdir(), "runmodel-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

// A stand-in for Claude Code: its init line names the run's model; its result's modelUsage lists Sonnet with MORE tokens than the run's own model.
function fakeClaude(initModel: string): string {
  const f = path.join(tmp, `fake-${initModel.replace(/[^a-z0-9]/gi, "_")}.cjs`);
  const init = { type: "system", subtype: "init", model: initModel, tools: [] };
  const result = {
    type: "result",
    subtype: "success",
    result: "ok",
    total_cost_usd: 0.2347,
    usage: { input_tokens: 2, output_tokens: 91, cache_read_input_tokens: 0, cache_creation_input_tokens: 1000 },
    modelUsage: {
      "claude-sonnet-5-5": { inputTokens: 50000, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, contextWindow: 200000 },
      [initModel]: { inputTokens: 900, cacheReadInputTokens: 0, cacheCreationInputTokens: 100, contextWindow: 1000000 },
    },
  };
  writeFileSync(f, `process.stdin.resume();process.stdin.on("end",()=>{process.stdout.write(${JSON.stringify(JSON.stringify(init))}+"\\n");process.stdout.write(${JSON.stringify(JSON.stringify(result))}+"\\n");});`);
  return f;
}

async function usageOf(initModel: string, env?: Record<string, string>): Promise<TurnUsage> {
  const r = new Runner({ local: true, closedShell: true, bin: process.execPath, binArgs: [fakeClaude(initModel)], cwd: tmp });
  let done: TurnEvent | undefined;
  await withHarnessEnv(env, async () => {
    for await (const ev of r.run({ prompt: "hello", cwd: tmp } as never)) if (ev.kind === "done") done = ev;
  });
  return (done as { usage: TurnUsage }).usage;
}

const WINDOWS = [{ key: "5h", usedPct: 26 }, { key: "7d", usedPct: 76 }];

describe("the model a run is shown as (#699)", () => {
  it("an Opus run whose modelUsage lists Sonnet with more tokens: the usage and the footer say Opus 5.5, with Opus's own context window", async () => {
    const u = await usageOf("claude-opus-5-5");
    expect(u.model).toBe("opus-5-5");
    expect(u.contextWindow).toBe(1000000);
    const footer = renderSmall(u, undefined, WINDOWS);
    expect(footer).toContain("Opus 5.5");
    expect(footer).not.toContain("Sonnet");
  });

  it("a Bedrock run (through the gateway): named by its Bedrock id, marked as a gateway run, and the footer shows no 5h/7d", async () => {
    const u = await usageOf("us.anthropic.claude-sonnet-4-6", { ANTHROPIC_BEDROCK_BASE_URL: "http://api/v1/llm/bedrock", CLAUDE_CODE_USE_BEDROCK: "1" });
    expect(u.model).toBe("us.anthropic.claude-sonnet-4-6");
    expect(u.gateway).toBe(true);
    // The worker's footer passes no windows for a gateway run (worker.ts footer).
    const footer = renderSmall(u, undefined, u.gateway ? [] : WINDOWS);
    expect(footer).toContain("Sonnet 4.6");
    expect(footer).not.toMatch(/5h|7d/);
  });

  it("a seat run is not a gateway run", async () => {
    expect((await usageOf("claude-sonnet-5-5")).gateway).toBeUndefined();
  });

  it("the parts on their own: the init line, and a run with no init line keeps what modelUsage said", () => {
    expect(initModelOf(JSON.stringify({ type: "system", subtype: "init", model: "claude-opus-5-5" }))).toBe("claude-opus-5-5");
    expect(initModelOf(JSON.stringify({ type: "result" }))).toBeNull();
    expect(initModelOf("not json")).toBeNull();
    expect(usageOfRun({ model: "sonnet-5-5" }, { model: null })).toEqual({ model: "sonnet-5-5" });
  });
});
