// `tonoman worker --v2`: runtime-worker. It pulls work from runtime-api over HTTP and runs a harness.
// It never opens a database. The variables are in docs/v2/contract.md, "Configuration of a standalone runtime":
//   TONOMAN_API_URL, TONOMAN_WORKER_TOKEN, TONOMAN_WORKER_SLOTS (default 2),
//   TONOMAN_INFERENCE (bedrock | anthropic | subscription; default bedrock),
//   TONOMAN_TURN_USERS (on = run the harness as its own Linux user), TONOMAN_JOB_UID (that user's number, default 20000).
import type { WorkItem, WorkResult } from "./client";
import { ApiClient } from "./client";
import { runWorkerLoop, type Handler } from "./loop";
import { dropAwsCredentials, gatewayServesLogins, type Inference } from "./harnessenv";
import { HarnessFailure, runHarnessJob, type JobDeps, type JobPayload } from "./job";
import { checkJobResult } from "./jobresult";
import { EventRecorder, toRunUsage } from "./events";
import { alivePath, touchAlive } from "./alive";
import { startRosterRefresh, refreshIntervalMs } from "./refresh";
import { runTurnItem, type TurnRuntime } from "./turns";
import { runSkillItem, type SkillRuntime } from "./skills";

const VERSION = "0.1.0-dev";

/** The handler of a worker: it picks the code that runs each kind of work item. */
export function makeHandler(deps: JobDeps, turns?: TurnRuntime & SkillRuntime): Handler {
  return async (item: WorkItem, ctx): Promise<WorkResult> => {
    if (item.kind === "skill_run" && turns) return runSkillItem(turns, item, ctx);
    if ((item.kind === "turn" || item.kind === "notice") && turns) {
      try {
        return await runTurnItem(turns, item, ctx, { inference: deps.inference, apiUrl: deps.apiUrl });
      } catch (e) {
        return { state: ctx.signal.aborted ? "cancelled" : "failed", error: `harness_error: ${(e as Error).message}` };
      }
    }
    if (item.kind !== "job") return { state: "failed", error: `this worker cannot run work of kind "${item.kind}"` };
    // The trace goes to runtime-api while the run goes on. A trace that fails to arrive never fails the run.
    const rec = new EventRecorder(ctx.postEvents, 500);
    try {
      const payload = item.payload as JobPayload & { resultSchema?: object };
      const out = await runHarnessJob(deps, item.id, payload, ctx.signal, rec);
      const usage = out.usage && toRunUsage(out.usage);
      // A job whose answer does not match its schema fails. It does not run again.
      const checked = checkJobResult(out.text, payload.resultSchema ?? {});
      if (!checked.ok) return { state: "failed", error: `schema_mismatch: ${checked.message}`, usage };
      return { state: "done", result: checked.value, usage };
    } catch (e) {
      if (e instanceof HarnessFailure) return { state: e.code === "cancelled" ? "cancelled" : "failed", error: `${e.code}: ${e.message}` };
      throw e;
    } finally {
      await rec.close();
    }
  };
}

export async function runWorkerV2(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const apiUrl = env.TONOMAN_API_URL;
  const token = env.TONOMAN_WORKER_TOKEN;
  if (!apiUrl) throw new Error("TONOMAN_API_URL is not set");
  if (!token) throw new Error("TONOMAN_WORKER_TOKEN is not set");
  const inference = (env.TONOMAN_INFERENCE ?? "bedrock") as Inference;
  if (!["bedrock", "anthropic", "subscription"].includes(inference)) throw new Error(`TONOMAN_INFERENCE must be bedrock, anthropic or subscription, not "${inference}"`);
  // The harness never gets an AWS credential. The worker does not keep one either.
  const dropped = dropAwsCredentials(process.env);
  if (dropped.length) process.stderr.write(`worker: removed ${dropped.join(", ")} from its environment\n`);

  const slots = Math.max(1, Number(env.TONOMAN_WORKER_SLOTS ?? 2) || 2);
  const turnUserUid = (env.TONOMAN_TURN_USERS ?? "").toLowerCase() === "on" ? Number(env.TONOMAN_JOB_UID ?? 20000) : undefined;
  const ac = new AbortController();
  process.once("SIGTERM", () => ac.abort());
  process.once("SIGINT", () => ac.abort());

  process.stdout.write(`worker: ${slots} slots, inference ${inference}, api ${apiUrl}\n`);
  const client = new ApiClient(apiUrl, token);
  // The turn runtime is made at the first turn, so a worker that only runs jobs never loads the v1 turn code.
  let made: Promise<TurnRuntime & SkillRuntime> | undefined;
  const lazy = (): Promise<TurnRuntime & SkillRuntime> => (made ??= import("./runtime").then((m) => m.createTurnRuntime(client, ac.signal, (l) => process.stderr.write(`worker: ${l}\n`), { inference, servesLogins: gatewayServesLogins(inference, env) })));
  const turns: TurnRuntime & SkillRuntime = {
    admit: async (a, e) => (await lazy()).admit(a, e),
    runTurn: async (i, k) => (await lazy()).runTurn(i, k),
    postNotice: async (i) => (await lazy()).postNotice(i),
    skillActs: async () => (await lazy()).skillActs(),
    refresh: async () => (await lazy()).refresh?.(),
    startSkillRun: (w, r) => client.startSkillRun(w, r),
  };
  // A worker whose agents only have scheduled Skills gets no message, so it looks at the roster itself.
  const stopRefresh = startRosterRefresh({ client, runtime: lazy, intervalMs: refreshIntervalMs(env), log: (l) => process.stderr.write(`worker: ${l}
`) });
  ac.signal.addEventListener("abort", stopRefresh, { once: true });
  await runWorkerLoop(
    {
      client,
      slots,
      version: VERSION,
      handler: makeHandler({ inference, apiUrl, turnUserUid }, turns),
      log: (l) => process.stderr.write(`worker: ${l}\n`),
      // The chart probes this file (`tonoman worker --v2 --alive <seconds>`).
      onAlive: () => void touchAlive(alivePath(env)),
    },
    ac.signal,
  );
}
