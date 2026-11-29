import { describe, it, expect } from "vitest";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { TurnEvent, TurnRequest, TurnRunner } from "../../core/contracts";
import { Runner } from "../../harness/claudecode";
import { harnessEnvFor, dropAwsCredentials } from "./harnessenv";
import { runHarnessJob, HarnessFailure } from "./job";

const fake = (f: (req: TurnRequest, signal?: AbortSignal) => AsyncIterable<TurnEvent>): TurnRunner => ({ run: f });
const deps = (r: TurnRunner, seen?: (e: Record<string, string>) => void) => ({
  inference: "bedrock" as const,
  apiUrl: "http://api:8080/",
  makeRunner: (env: Record<string, string>) => { seen?.(env); return r; },
});
const payload = { prompt: "p", gatewayToken: "w1.sig", timeoutSeconds: 5 };

describe("harness env", () => {
  it("gives a Bedrock harness the gateway settings and no credential", () => {
    const e = harnessEnvFor({ inference: "bedrock", apiUrl: "http://api:8080/", gatewayToken: "w.s", model: "m1" });
    expect(e).toMatchObject({
      CLAUDE_CODE_USE_BEDROCK: "1",
      CLAUDE_CODE_SKIP_BEDROCK_AUTH: "1",
      ANTHROPIC_BEDROCK_BASE_URL: "http://api:8080/v1/llm/bedrock",
      ANTHROPIC_MODEL: "m1",
      ANTHROPIC_CUSTOM_HEADERS: "x-tonoman-gateway-token: w.s",
    });
    expect(Object.keys(e).filter((k) => /KEY|SECRET|TOKEN|DATABASE/.test(k) && k !== "ANTHROPIC_CUSTOM_HEADERS")).toEqual([]);
  });
  it("gives an Anthropic harness the gateway address and a placeholder key", () => {
    const e = harnessEnvFor({ inference: "anthropic", apiUrl: "http://api:8080", gatewayToken: "w.s" });
    expect(e).toMatchObject({ ANTHROPIC_BASE_URL: "http://api:8080/v1/llm/anthropic", ANTHROPIC_API_KEY: "unused" });
    expect(e.CLAUDE_CODE_USE_BEDROCK).toBeUndefined();
  });
  it("gives a subscription harness nothing but the model", () => {
    expect(harnessEnvFor({ inference: "subscription", apiUrl: "http://api:8080", gatewayToken: "x", model: "m" })).toEqual({ ANTHROPIC_MODEL: "m" });
    expect(harnessEnvFor({ inference: "subscription", apiUrl: "http://api:8080" })).toEqual({});
    expect(harnessEnvFor({ inference: "subscription", apiUrl: "http://api:8080", oauthToken: "t" })).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: "t" });
  });
  it("removes AWS credentials from an environment", () => {
    const env: NodeJS.ProcessEnv = { AWS_ACCESS_KEY_ID: "a", AWS_SECRET_ACCESS_KEY: "b", AWS_SESSION_TOKEN: "c", AWS_REGION: "us-east-1", PATH: "/bin" };
    expect(dropAwsCredentials(env).sort()).toEqual(["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"]);
    expect(env).toEqual({ AWS_REGION: "us-east-1", PATH: "/bin" });
  });
});

describe("runHarnessJob", () => {
  it("runs the harness lean, in a temp folder that is gone afterwards, and returns the text and usage", async () => {
    let cwd = "";
    let seenEnv: Record<string, string> = {};
    const r = fake(async function* (req) {
      cwd = req.cwd!;
      expect(req.lean).toBe(true);
      expect((await fs.stat(cwd)).isDirectory()).toBe(true);
      yield { kind: "done", final: '{"a":1}', usage: { inputTokens: 5, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.01 } } as TurnEvent;
    });
    const out = await runHarnessJob(deps(r, (e) => (seenEnv = e)), "job1", payload, new AbortController().signal);
    expect(out.text).toBe('{"a":1}');
    expect(out.usage).toMatchObject({ inputTokens: 5, outputTokens: 2 });
    expect(seenEnv.ANTHROPIC_CUSTOM_HEADERS).toContain("w1.sig");
    await expect(fs.stat(cwd)).rejects.toThrow();
  });

  it("an error event is a model_error", async () => {
    const r = fake(async function* () { yield { kind: "error", err: new Error("throttled") } as TurnEvent; });
    await expect(runHarnessJob(deps(r), "j", payload, new AbortController().signal)).rejects.toMatchObject({ code: "model_error", message: "throttled" });
  });

  it("a cancel stops the harness and says cancelled", async () => {
    const ac = new AbortController();
    let stoppedAt = 0;
    const r = fake(async function* (_q, signal) {
      await new Promise<void>((res) => signal!.addEventListener("abort", () => res(), { once: true }));
      stoppedAt = Date.now();
      yield { kind: "error", err: new Error("killed") } as TurnEvent;
    });
    const p = runHarnessJob(deps(r), "j", payload, ac.signal);
    const t0 = Date.now();
    setTimeout(() => ac.abort(), 100);
    await expect(p).rejects.toMatchObject({ code: "cancelled" });
    expect(stoppedAt - t0).toBeLessThan(4000); // the abort comes at 100 ms. The margin is for a busy machine.
  });

  it("a run past its time limit says timeout", async () => {
    const r = fake(async function* (_q, signal) {
      await new Promise<void>((res) => signal!.addEventListener("abort", () => res(), { once: true }));
      yield { kind: "error", err: new Error("killed") } as TurnEvent;
    });
    await expect(runHarnessJob(deps(r), "j", { ...payload, timeoutSeconds: 1 }, new AbortController().signal)).rejects.toMatchObject({ code: "timeout" });
  });

  it("refuses an item with no gateway token", async () => {
    const r = fake(async function* () {});
    await expect(runHarnessJob(deps(r), "j", { prompt: "p" }, new AbortController().signal)).rejects.toBeInstanceOf(HarnessFailure);
  });
});

// The real runner, with a fake `claude` script. Needs a POSIX shell, so it runs on Linux and macOS.
describe.skipIf(process.platform === "win32")("the real Claude Code runner", () => {
  it("starts claude print mode with the gateway settings, and without the worker's secrets", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "fakeclaude-"));
    const bin = path.join(dir, "claude");
    await fs.writeFile(
      bin,
      `#!/bin/sh
cat >/dev/null
printf '{"type":"result","subtype":"success","is_error":false,"result":"%s|%s|%s|%s|%s","total_cost_usd":0}\\n' "$ANTHROPIC_BEDROCK_BASE_URL" "$CLAUDE_CODE_SKIP_BEDROCK_AUTH" "$ANTHROPIC_CUSTOM_HEADERS" "\${DATABASE_URL:-none}" "\${AWS_SECRET_ACCESS_KEY:-none}"
`,
      { mode: 0o755 },
    );
    process.env.DATABASE_URL = "postgres://secret";
    process.env.AWS_SECRET_ACCESS_KEY = "aws-secret";
    try {
      const runner = (env: Record<string, string>) => new Runner({ local: true, backend: "bedrock", harnessEnv: env, closedShell: true, bin });
      const out = await runHarnessJob({ inference: "bedrock", apiUrl: "http://api:8080", makeRunner: runner }, "j", payload, new AbortController().signal);
      expect(out.text).toBe("http://api:8080/v1/llm/bedrock|1|x-tonoman-gateway-token: w1.sig|none|none");
    } finally {
      delete process.env.DATABASE_URL;
      delete process.env.AWS_SECRET_ACCESS_KEY;
    }
  });
});
