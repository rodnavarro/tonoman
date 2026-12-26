// Runs `turn` and `notice` work items (docs/v2/contract.md, "Seam 1" and "Seam 2").
//
// A turn goes: the gates (`admit`), then the v1 turn code (`runTurn`) inside `runInTurn`, then the
// result. The turn code is the same code v1 runs under Temporal. Here the cancel signal and the
// heartbeat come from the worker's loop. A message that `admit` stops ends the item `done` with no turn.
import type { Envelope, TurnUsage } from "../../core/contracts";
import { budgetNotice, failureReason, isNotLoggedInError, notSignedInSentence, RESTART_NOTE } from "../../turnfailure";
import { runInTurn, type TurnContext } from "../../worker/turncontext";
import type { Admission } from "../../worker/admit";
import type { NoticeInput, TurnInput } from "../../worker/activities";
import { withHarnessEnv } from "../../harness/turnharnessenv";
import type { WorkItem, WorkResult } from "./client";
import { harnessEnvFor, turnTokenEnv, type Inference } from "./harnessenv";
import { inferenceFamily, routeProblemNotice } from "./inferenceroute";
import { channelConversation } from "../channels/keys";
import { EventRecorder, toRunUsage } from "./events";
import type { HandlerContext } from "./loop";
import type { TurnCloud } from "./turnpolicy";
import { withTurnMcpServers } from "./turnmcp";

/** What a turn needs from the worker's runtime. `createTurnRuntime` makes the real one. */
export interface TurnRuntime {
  /** Runs the gates for one message. `null` when the agent is not in the roster. `cloud` is how the policy gate asks Cloud (this turn's token); a turn without it has no policy gate. */
  admit(agent: string, env: Envelope, cloud?: TurnCloud): Promise<Admission | null>;
  /** Gives the agent's connector the channel address that runtime-api saved with the conversation (Teams). Before any send. */
  adopt?(agent: string, conversation: string, channelRef: unknown): Promise<void>;
  /** Runs a whole work item with one built runtime, so a roster change in the middle does not swap the connectors.
   *  `channel` is the conversation's channel: the agent answers through that channel's connector. */
  scope?<R>(channel: string, fn: () => Promise<R>): Promise<R>;
  /**
   * Runs one turn. `session` is what the queue says: the key, and whether to resume it. `rec` records
   * the events of the work item (its trace, and the replies of a Hub chat); the caller closes it. Answers the usage of the turn, when there is one.
   */
  runTurn(input: TurnInput, session: { key: string; resume: boolean; rec: EventRecorder }): Promise<{ usage?: TurnUsage } | void>;
  postNotice(input: NoticeInput): Promise<void>;
  /** A sign-in from the Hub's page (second-brain#626): start the agent's (or one person's) login and give the address; then give it the code. The runtime that has no gate has neither. */
  signInStart?(agent: string, user?: string): Promise<{ ok: true; url: string } | { ok: false; reason: string }>;
  signInFinish?(agent: string, user: string | undefined, speaker: string, code: string): Promise<{ ok: true } | { ok: false; reason: string }>;
  /** Builds the runtime if it is not built, or again if the roster changed. */
  refresh?(): Promise<void>;
}

/** The longest a turn may run. v1's activity had the same limit (`startToCloseTimeout`). */
export const TURN_TIMEOUT_MS = 20 * 60_000;

interface TurnPayload {
  agent: string;
  conversation: string;
  channel: string;
  channelRef?: unknown;
  user: string | null;
  text: string;
  fromSystem?: boolean;
  mediaPaths?: string[];
  drewOn?: string[];
  sessionKey: string;
  resume: boolean;
  afterInterruption?: boolean;
  /** Set by runtime-api when its gateway is on: this work item's token, and the model the gateway forwards. */
  gatewayToken?: string;
  /** How this agent thinks, when it has a route of its own (Cloud's inference route; set by runtime-api in this claim): `bedrock`, `anthropic_key` or `endpoint`. Absent on the seat.
   *  `routeProblem` says why the route cannot run yet. Never a key. */
  route?: string;
  routeProblem?: string;
  /** The address of the Hub page that signs this agent in to Claude (second-brain#626), when Cloud serves one: a not-signed-in reply ends with it. */
  signInUrl?: string;
  /** The token of this one turn for Cloud's API, and Cloud's address (runtime-api makes them; see turntoken.ts). */
  turnToken?: string;
  cloudApiUrl?: string;
  model?: string;
  /** Set by runtime-api when the operator gives this agent's turns MCP servers (api/turnmcp.ts): in this claim only. Header values are credentials. */
  mcpServers?: unknown;
  mcpAllowedHosts?: unknown;
  /** The names of the servers that asked for the caller identity (runtime-api): the worker builds the headers for the turn (callerid.ts). */
  mcpCallerIdentity?: unknown;
  /** The channel of the messages of this turn (runtime-api, from the message rows); the conversation's `channel` can differ. The caller identity follows this one. */
  messageChannel?: string;
}

/** How the worker reaches the model: `subscription` is the Claude login of v1; the others go through runtime-api's gateway. */
export interface TurnInference {
  inference: Inference;
  apiUrl: string;
  /** Tests: how the MCP servers of a turn are resolved and where their folder goes. */
  mcp?: { lookup?: (host: string) => Promise<{ address: string }[]>; tmpRoot?: string };
}

interface NoticePayload {
  agent: string;
  conversation: string;
  channel: string;
  channelRef?: unknown;
  notice: "restart";
}

/** The context the turn code sees: no heartbeat of its own (the loop sends one each second), and the loop's cancel. */
function contextFor(signal: AbortSignal, workId: string, events: EventRecorder): TurnContext {
  const cancelled = new Promise<never>((_resolve, reject) => {
    const stop = () => reject(new Error("cancelled"));
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
  });
  cancelled.catch(() => {}); // a turn that never listens must not end the process
  return { heartbeat: () => {}, cancellationSignal: signal, cancelled, workId, events };
}

export async function runTurnItem(rt: TurnRuntime, item: WorkItem, ctx: HandlerContext, how?: TurnInference): Promise<WorkResult> {
  const channel = (item.payload as { channel?: string }).channel ?? "";
  return rt.scope ? rt.scope(channel, () => runItem(rt, item, ctx, how)) : runItem(rt, item, ctx, how);
}

async function runItem(rt: TurnRuntime, item: WorkItem, ctx: HandlerContext, how?: TurnInference): Promise<WorkResult> {
  if (item.kind === "notice") {
    const n = item.payload as NoticePayload;
    n.conversation = channelConversation(n.channel, n.agent, n.conversation); // the key the channel knows
    // The Hub connector posts to the work item, so a notice runs in a context that names it.
    const rec = new EventRecorder(ctx.postEvents, 500);
    try {
      if (n.channelRef) await rt.adopt?.(n.agent, n.conversation, n.channelRef);
      await runInTurn(contextFor(ctx.signal, item.id, rec), () => rt.postNotice({ agent: n.agent, conversation: n.conversation, channel: n.channel, text: RESTART_NOTE }));
    } finally {
      await rec.close();
    }
    return { state: "done" };
  }

  // One recorder for the work item: the trace and the channel's replies share its numbers.
  const rec = new EventRecorder(ctx.postEvents, 500);
  try {
    return await turnItem(rt, item, ctx, rec, how);
  } finally {
    await rec.close(); // a trace that did not arrive never fails the turn
  }
}

async function turnItem(rt: TurnRuntime, item: WorkItem, ctx: HandlerContext, rec: EventRecorder, how?: TurnInference): Promise<WorkResult> {
  const p = item.payload as TurnPayload;
  // Through the gateway the harness is given this item's token (and the model the gateway forwards). It goes into the
  // harness environment of this turn only, by the same function the jobs use, and it is never logged.
  let harnessEnv: Record<string, string> | undefined;
  // An agent with a route of its own (Bedrock, an API key, an endpoint) goes through the gateway whatever its pool's inference is: the gateway picks the upstream and the key.
  const inference = how ? inferenceFamily(p.route, how.inference) : undefined;
  if (how && inference && inference !== "subscription") {
    if (!p.gatewayToken) return { state: "failed", error: "harness_error: the work item has no gateway token" };
    harnessEnv = harnessEnvFor({ inference, apiUrl: how.apiUrl, gatewayToken: p.gatewayToken, model: p.model });
  }
  // The token for Cloud's API goes in whatever the inference is, as an environment variable of this turn's harness only (never an argument).
  const tokenEnv = turnTokenEnv(p);
  if (Object.keys(tokenEnv).length) harnessEnv = { ...(harnessEnv ?? {}), ...tokenEnv };
  p.conversation = channelConversation(p.channel, p.agent, p.conversation); // the key the channel knows (keys.ts)
  const env: Envelope = { channel: p.channel, conversation: p.conversation, user: p.user ?? "", text: p.text, mediaPaths: p.mediaPaths ?? [] };
  const timeout = AbortSignal.timeout(TURN_TIMEOUT_MS);
  const signal = AbortSignal.any([ctx.signal, timeout]);
  // The gates may answer in the channel, and the Hub connector posts to the work item: they run in the turn's context too.
  const turnCtx = contextFor(signal, item.id, rec);
  if (p.channelRef) await rt.adopt?.(p.agent, p.conversation, p.channelRef);
  // A route that cannot run yet (a key is not set) is told in words, in the channel, and no turn is started.
  if (p.routeProblem) {
    await runInTurn(turnCtx, () => rt.postNotice({ agent: p.agent, conversation: p.conversation, channel: p.channel, text: routeProblemNotice(p.routeProblem!) })).catch(() => {});
    return { state: "failed", error: `route_not_ready: ${p.routeProblem}` };
  }
  // The policy gate asks Cloud with this turn's token (#401). Without a token and an address (a runtime with no Cloud), it has no one to ask.
  const cloud = p.turnToken && p.cloudApiUrl ? { apiUrl: p.cloudApiUrl, token: p.turnToken } : undefined;
  const admission = await runInTurn(turnCtx, () => rt.admit(p.agent, env, cloud));
  if (!admission) return { state: "failed", error: `harness_error: no agent "${p.agent}" in the roster` };
  // A message the gates stopped starts no turn. The gate has said what it had to say in the channel.
  if (!admission.admitted) return { state: "done" };

  const input: TurnInput = {
    agent: p.agent,
    conversation: p.conversation,
    channel: p.channel,
    text: p.text,
    user: p.user ?? "",
    mediaPaths: p.mediaPaths?.length ? p.mediaPaths : undefined,
    afterInterruption: p.afterInterruption,
    fromSystem: p.fromSystem,
    drewOn: p.drewOn?.length ? p.drewOn : undefined,
  };
  try {
    // The operator's MCP servers of this agent, for this turn only (turnmcp.ts). A refused server fails the turn here, and the person is told below.
    const ran = await withTurnMcpServers(p, () => withHarnessEnv(harnessEnv, () => runInTurn(turnCtx, () => rt.runTurn(input, { key: p.sessionKey, resume: p.resume, rec }))), { ...how?.mcp, log: (l) => console.log(`worker: ${p.agent} ${l}`) });
    const usage = ran && ran.usage ? toRunUsage(ran.usage) : undefined;
    // The turn code may end quietly after a cancel (it leaves the partial answer in the channel). It was still cancelled.
    return ctx.signal.aborted ? { state: "cancelled", usage } : { state: "done", usage };
  } catch (e) {
    // Cancelled by a new message, `/stop` or a stop of the worker: the turn code already left what it
    // had said in the channel. Nothing more is owed.
    if (ctx.signal.aborted) return { state: "cancelled" };
    if (timeout.aborted) {
      // The time limit is a failure like any other: the trace gets the turn's own `error` event, and the person is told.
      const what = `the turn ran longer than ${TURN_TIMEOUT_MS / 60_000} minutes`;
      rec.emit("error", { message: `timeout: ${what}` });
      await runInTurn(turnCtx, () =>
        rt.postNotice({ agent: p.agent, conversation: p.conversation, channel: p.channel, text: `⚠️ I hit an error and couldn't finish that — ${what}.` }),
      ).catch(() => {});
      return { state: "failed", error: `timeout: ${what}` };
    }
    // Never die silently: a turn that failed still owes the person an explanation (as v1's workflow does).
    const why = failureReason(e);
    const authFailure = isNotLoggedInError(why);
    // A turn that the gateway refused for its budget is told with the gateway's own sentence, in the chat and in the trace.
    const budget = budgetNotice(why);
    // The turn failed for good: this is the error the chat shows (the error of one attempt, which the turn code repaired, is not sent).
    rec.emit("error", { message: budget ? budget.replace(/^⚠️ /, "") : why.slice(0, 500) });
    await runInTurn(turnCtx, () =>
      rt.postNotice({
        agent: p.agent,
        conversation: p.conversation,
        channel: p.channel,
        text: budget ?? (authFailure ? notSignedInSentence({ link: p.signInUrl }) : `⚠️ I hit an error and couldn't finish that — ${why.slice(0, 200)}`),
        authFailure: authFailure ? { user: p.user ?? undefined, reason: why } : undefined,
      }),
    ).catch(() => {});
    return { state: "failed", error: `harness_error: ${why.slice(0, 500)}` };
  }
}
