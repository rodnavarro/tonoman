// Runs a `job` work item: one harness run (Claude Code, print mode, stream-json), no tools, in a
// temp workspace, as the turn user when TONOMAN_TURN_USERS is on. The model's answer comes back
// as text; checking it against the result schema is `jobresult.ts`.
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { TurnEvent, TurnRunner, TurnUsage } from "../../core/contracts";
import { Runner } from "../../harness/claudecode";
import { asUser, asTheUser, removeAsUser, type TurnUser } from "../../harness/launch";
import { harnessEnvFor, type Inference } from "./harnessenv";
import type { EventRecorder } from "./events";

export interface JobPayload {
  /** The whole prompt: the agent's instructions, the request's, the input and the schema. */
  prompt: string;
  model?: string;
  timeoutSeconds?: number;
  gatewayToken?: string;
}

export interface HarnessOutput {
  text: string;
  usage?: TurnUsage;
}

/** Why a harness run did not give an answer. `code` is one of the job error codes. */
export class HarnessFailure extends Error {
  constructor(readonly code: "timeout" | "model_error" | "harness_error" | "cancelled", message: string) {
    super(message);
  }
}

export interface JobDeps {
  inference: Inference;
  apiUrl: string;
  /** The Linux user number the harness runs as. Unset: it runs as the worker's own user. */
  turnUserUid?: number;
  /** For tests: makes the runner. The default is Claude Code with the gateway settings. */
  makeRunner?: (harnessEnv: Record<string, string>) => TurnRunner;
}

/** Where the Claude login is, for `subscription`: under the worker's HOME, so a non-root worker can write it. */
const loginHome = (): string => process.env.CLAUDE_CONFIG_DIR || path.join(process.env.HOME || os.homedir(), ".claude");

const defaultRunner = (inference: Inference) => (harnessEnv: Record<string, string>): TurnRunner =>
  new Runner({
    local: true,
    backend: inference === "bedrock" ? "bedrock" : "subscription",
    harnessEnv,
    closedShell: true,
    maxTurns: 1,
    ...(inference === "subscription" ? { configHome: loginHome() } : {}),
  });

/** Makes the job's own folder. As the turn user when there is one, so the worker (root) never writes in the user's home. */
async function workspace(id: string, user?: TurnUser): Promise<{ dir: string; remove(): Promise<void> }> {
  if (user) {
    const dir = `${user.home}/tmp/job-${id}`;
    await asTheUser(user, 'mkdir -p -- "$1"', [dir]);
    return { dir, remove: async () => void (await removeAsUser(user, [dir]).catch(() => false)) };
  }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `tonoman-job-${id.slice(0, 8)}-`));
  return { dir, remove: () => fs.rm(dir, { recursive: true, force: true }) };
}

export async function runHarnessJob(deps: JobDeps, id: string, p: JobPayload, signal: AbortSignal, rec?: EventRecorder): Promise<HarnessOutput> {
  if (deps.inference !== "subscription" && !p.gatewayToken) throw new HarnessFailure("harness_error", "the work item has no gateway token");
  const env = harnessEnvFor({ inference: deps.inference, apiUrl: deps.apiUrl, gatewayToken: p.gatewayToken, model: p.model, oauthToken: process.env.CLAUDE_CODE_OAUTH_TOKEN });
  const runner = (deps.makeRunner ?? defaultRunner(deps.inference))(env);
  const user = deps.turnUserUid !== undefined ? await asUser(deps.turnUserUid) : undefined;
  const ws = await workspace(id, user);

  const timeoutMs = Math.min(900, Math.max(1, p.timeoutSeconds ?? 300)) * 1000;
  const timer = AbortSignal.timeout(timeoutMs);
  const stop = AbortSignal.any([signal, timer]);
  try {
    let done: TurnEvent | undefined;
    rec?.emit("prompt", { text: p.prompt, model: p.model ?? null });
    for await (const ev of runner.run({ prompt: p.prompt, lean: true, model: p.model, cwd: ws.dir, ...(user ? { runAs: user } : {}) }, stop)) {
      if (ev.kind === "text" && ev.text) rec?.text(ev.text);
      else if (ev.kind === "tool") rec?.emit("tool", { tool: ev.tool ?? "", text: ev.text ?? "" });
      if (ev.kind === "done") {
        done = ev;
        if (ev.usage) rec?.emit("usage", { ...ev.usage });
        rec?.emit("done", { text: ev.final ?? "", capped: ev.capped ?? false });
      } else if (ev.kind === "error") {
        rec?.emit("error", { message: ev.err?.message ?? "error" });
        if (signal.aborted) throw new HarnessFailure("cancelled", "the job was cancelled");
        if (timer.aborted) throw new HarnessFailure("timeout", `the job ran longer than ${timeoutMs / 1000} seconds`);
        throw new HarnessFailure("model_error", ev.err?.message ?? "the model returned an error");
      }
    }
    if (signal.aborted) throw new HarnessFailure("cancelled", "the job was cancelled");
    if (timer.aborted) throw new HarnessFailure("timeout", `the job ran longer than ${timeoutMs / 1000} seconds`);
    if (!done) throw new HarnessFailure("harness_error", "the harness ended with no result");
    return { text: done.final ?? "", usage: done.usage };
  } finally {
    await ws.remove();
  }
}
