// `tonoman worker --v2`: runtime-worker. It pulls work from runtime-api over HTTP and runs a harness.
// It never opens a database. The variables are in docs/v2/contract.md, "Configuration of a standalone runtime":
//   TONOMAN_API_URL, TONOMAN_WORKER_TOKEN, TONOMAN_WORKER_SLOTS (default 2),
//   TONOMAN_INFERENCE (bedrock | anthropic | subscription; default bedrock),
//   TONOMAN_TURN_USERS (on = run the harness as its own Linux user), TONOMAN_JOB_UID (that user's number, default 20000).
import { unsetBlankPaths } from "./emptyenv";
import type { WorkItem, WorkResult } from "./client";
import { ApiClient } from "./client";
import { runWorkerLoop, type Handler } from "./loop";
import { dropAwsCredentials, gatewayServesLogins, type Inference } from "./harnessenv";
import { HarnessFailure, runHarnessJob, sweepJobDirs, type JobDeps, type JobPayload } from "./job";
import { checkJobResult } from "./jobresult";
import { EventRecorder, toRunUsage } from "./events";
import { alivePath, touchAlive } from "./alive";
import { startRosterRefresh, refreshIntervalMs } from "./refresh";
import { runTurnItem, type TurnRuntime } from "./turns";
import { lazyTurnRuntime } from "./lazyruntime";
import { runSkillItem, type SkillRuntime } from "./skills";
import { withGateway } from "../../worker/gatewayctx";
import { runVaultRefresh, VaultRefreshError, type VaultRefreshDeps, type VaultRefreshPayload } from "./vaultrefresh";
import { startLocalRuntime } from "./localruntime";

const VERSION = "0.1.0-dev";

/** The handler of a worker: it picks the code that runs each kind of work item. */
export function makeHandler(deps: JobDeps, turns?: TurnRuntime & SkillRuntime, vault: VaultRefreshDeps = {}): Handler {
  return async (item: WorkItem, ctx): Promise<WorkResult> => {
    // The refresh of a vault (Cloud queued `vault_changed`): v1's refresh, once, through Cloud's vault routes. The result is for runtime-api to publish.
    if (item.kind === "vault_refresh") {
      try {
        return { state: "done", result: await runVaultRefresh(vault, item.payload as VaultRefreshPayload) };
      } catch (e) {
        if (e instanceof VaultRefreshError) return { state: "failed", error: `harness_error: ${e.message}` };
        return { state: ctx.signal.aborted ? "cancelled" : "failed", error: `harness_error: the vault refresh stopped (${(e as Error).name})` };
      }
    }
    // The gateway of this work item (its address and its token): a model server that a flow names as `gateway:<name>` is reached through it, with no key held by the worker.
    const gateway = () => {
      const token = (item.payload as { gatewayToken?: unknown }).gatewayToken;
      return typeof token === "string" && token && deps.apiUrl ? { api: deps.apiUrl, token } : undefined;
    };
    if (item.kind === "skill_run" && turns) return withGateway(gateway(), () => runSkillItem(turns, item, ctx));
    if ((item.kind === "turn" || item.kind === "notice") && turns) {
      try {
        return await withGateway(gateway(), () => runTurnItem(turns, item, ctx, { inference: deps.inference, apiUrl: deps.apiUrl }));
      } catch (e) {
        return { state: ctx.signal.aborted ? "cancelled" : "failed", error: `harness_error: ${(e as Error).message}` };
      }
    }
    // A sign-in from the Hub's page (second-brain#626). The answer is the result; a refusal is a result too, with its reason in words (never a failed item the person cannot read).
    if ((item.kind === "auth_start" || item.kind === "auth_code") && turns) {
      const p = item.payload as { agent?: string; user?: string; speaker?: string; code?: string };
      if (!p.agent) return { state: "failed", error: "harness_error: no agent in the sign-in" };
      if (item.kind === "auth_start") return { state: "done", result: turns.signInStart ? await turns.signInStart(p.agent, p.user || undefined) : { ok: false, reason: "this runtime cannot sign an agent in" } };
      if (!p.code) return { state: "done", result: { ok: false, reason: "no code was given" } };
      return { state: "done", result: turns.signInFinish ? await turns.signInFinish(p.agent, p.user || undefined, p.speaker || p.user || "hub", p.code) : { ok: false, reason: "this runtime cannot sign an agent in" } };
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

/** The local model of the vault refresh (`TONOMAN_BRAIN_REFRESH_URL`, as in v1). Without it, pages are mapped and not connected by topic. */
export function refreshProvider(env: NodeJS.ProcessEnv): VaultRefreshDeps["provider"] {
  const url = (env.TONOMAN_BRAIN_REFRESH_URL ?? "").replace(/\/+$/, "");
  return url ? { name: "brain-refresh", url, model: env.TONOMAN_BRAIN_REFRESH_MODEL || "gemma4:e4b-it-qat", timeoutMs: 180_000 } : undefined;
}

export async function runWorkerV2(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  // process.env is what the worker's code reads for its folders; a blank value there is a stack's mistake and is taken as not set.
  const blank = unsetBlankPaths(process.env);
  if (env !== process.env) unsetBlankPaths(env);
  if (blank.length) process.stderr.write(`worker: ${blank.join(", ")} was set to an empty value; it is treated as not set (the default folder is used)
`);
  const apiUrl = env.TONOMAN_API_URL;
  const token = env.TONOMAN_WORKER_TOKEN;
  if (!apiUrl) throw new Error("TONOMAN_API_URL is not set");
  if (!token) throw new Error("TONOMAN_WORKER_TOKEN is not set");
  const inference = (env.TONOMAN_INFERENCE ?? "bedrock") as Inference;
  if (!["bedrock", "anthropic", "subscription"].includes(inference)) throw new Error(`TONOMAN_INFERENCE must be bedrock, anthropic or subscription, not "${inference}"`);
  // The harness never gets an AWS credential. The worker does not keep one either.
  const dropped = dropAwsCredentials(process.env);
  if (dropped.length) process.stderr.write(`worker: removed ${dropped.join(", ")} from its environment\n`);

  // At least 2: a recap run holds one poller while it waits for its turn, and the turn needs another (a worker with one poller would wait for itself).
  const slots = Math.max(2, Number(env.TONOMAN_WORKER_SLOTS ?? 2) || 2);
  const turnUserUid = (env.TONOMAN_TURN_USERS ?? "").toLowerCase() === "on" ? Number(env.TONOMAN_JOB_UID ?? 20000) : undefined;
  const ac = new AbortController();
  process.once("SIGTERM", () => ac.abort());
  process.once("SIGINT", () => ac.abort());

  process.stdout.write(`worker: ${slots} slots, inference ${inference}, api ${apiUrl}\n`);
  // A run that was cut short by a stop of this worker may have left its folder (it may hold a job's MCP file): the old ones go.
  void sweepJobDirs().catch(() => {});
  const client = new ApiClient(apiUrl, token);
  // The turn runtime is made at the first turn, so a worker that only runs jobs never loads the v1 turn code.
  let made: Promise<TurnRuntime & SkillRuntime> | undefined;
  const lazy = (): Promise<TurnRuntime & SkillRuntime> => (made ??= startLocalRuntime(env).then((r) => { if (r) ac.signal.addEventListener("abort", r.close, { once: true }); return import("./runtime"); }).then((m) => m.createTurnRuntime(client, ac.signal, (l) => process.stderr.write(`worker: ${l}\n`), { inference, servesLogins: gatewayServesLogins(inference, env) })));
  const turns = lazyTurnRuntime(lazy, (w, r, parent) => client.startSkillRun(w, r, parent));
  // A worker whose agents only have scheduled Skills gets no message, so it looks at the roster itself.
  const stopRefresh = startRosterRefresh({ client, runtime: lazy, intervalMs: refreshIntervalMs(env), log: (l) => process.stderr.write(`worker: ${l}
`) });
  ac.signal.addEventListener("abort", stopRefresh, { once: true });
  await runWorkerLoop(
    {
      client,
      slots,
      version: VERSION,
      handler: makeHandler({ inference, apiUrl, turnUserUid }, turns, { provider: refreshProvider(env), log: (l) => process.stderr.write(`worker: ${l}
`) }),
      log: (l) => process.stderr.write(`worker: ${l}\n`),
      // The chart probes this file (`tonoman worker --v2 --alive <seconds>`).
      onAlive: () => void touchAlive(alivePath(env)),
    },
    ac.signal,
  );
}
