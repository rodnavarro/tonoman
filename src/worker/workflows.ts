// One workflow per conversation. The workflow id IS the conversation key, which buys three things
// at once:
//
//   - affinity, without a lookup table: signalWithStart on that id reaches the right conversation
//     whether or not one is already running;
//   - ordering, for free: Temporal serializes signals to a workflow, so two people typing at once
//     cannot interleave two turns;
//   - interruption, as a first-class operation rather than a race: a message arriving mid-turn
//     cancels the turn's scope.
//
// What a canceled turn leaves behind is the part worth getting right. The partial answer stays in
// the channel, marked as interrupted, and is carried into the next turn — so the next answer knows
// what this one had already found instead of starting blind.
//
// This is the Tonoman runtime, not Tonoman Cloud: an operator running Tonoman on their own machine
// gets the same durability and the same interruption. All Cloud adds is where the roster came from.

import {
  CancellationScope,
  condition,
  continueAsNew,
  defineSignal,
  isCancellation,
  ParentClosePolicy,
  proxyActivities,
  setHandler,
  sleep,
  startChild,
  workflowInfo,
  patched,
} from "@temporalio/workflow";
import type { Activities } from "./activities";
import { plaudPollBody, runSkillBody, dropsPollBody, skillsTickBody, agendaTickBody, type SkillEnv, type PollInput, type RunSkillInput, type DropsPollInput, type SkillsTickInput, type AgendaTickInput } from "./skillbody";
// From `turnfailure`, NOT from `authflow`. A workflow is bundled into a sandbox with no Node
// built-ins, and `authflow` imports `node:child_process` to drive the harness — importing it here
// fails the webpack build and the worker never starts, which looks like a hang rather than a bad
// import. These are pure string functions, which is also what keeps the workflow deterministic.
import { failureReason, isNotLoggedInError, notLoggedInNotice } from "../turnfailure";
import { isFinalLaunch, recordingKey, skillGate } from "./recordingkey";
import { ApplicationFailure, TemporalFailure, WorkflowExecutionAlreadyStartedError } from "@temporalio/common";

const { runTurn, postNotice } = proxyActivities<Activities>({
  // A turn is a person waiting on an LLM: minutes, not seconds. The heartbeat is what makes a dead
  // worker detectable in seconds anyway, so the long timeout costs nothing in responsiveness.
  startToCloseTimeout: "20 minutes",
  // 60s, with the activity keeping itself alive on a 15s timer. 30 seconds was a gap the model
  // could exceed just by THINKING after a large tool result, which killed real turns. The margin
  // matters because a big synchronous parse can briefly block the timer too — and a blocked event
  // loop is exactly what this timeout should still catch.
  heartbeatTimeout: "60 seconds",
  // A turn is not idempotent — it posts to a channel and spends money. One attempt, then surface it.
  retry: { maximumAttempts: 1 },
});

export interface Inbound {
  text: string;
  user: string;
  ts: string;
  /** The platform wrote this, not the person (a recap announcement). `user` is still who it is for,
   *  and whose subscription pays for it. */
  fromSystem?: boolean;
  /** Paths to files attached to the message, on the shared volume for the turn to read. Absent for
   *  an ordinary message — every message today — so the turn is unchanged. */
  mediaPaths?: string[];
  /** Brains this message draws on (a Skill's announcement). */
  drewOn?: string[];
}

export interface ConversationInput {
  /** Which agent in the roster serves this conversation. */
  agent: string;
  /** The connector's conversation key — what `reply()` is opened on. */
  conversation: string;
  channel: string;
  /** Only ever set by continueAsNew, to carry a queued message across the history boundary.
   *
   *  NOT set by the caller: `signalWithStart` starts the workflow AND delivers the signal, so a
   *  message passed here as well would be queued twice — which is exactly what made every first
   *  message of a conversation get two answers. The signal is the only carrier from outside. */
  first?: Inbound;
}

export const messageSignal = defineSignal<[Inbound]>("message");

/** How many turns one run serves before continuing as new. Temporal's history is finite; a
 *  long-lived conversation has to hand off rather than grow forever. */
const TURNS_PER_RUN = 200;

export async function conversationWorkflow(input: ConversationInput): Promise<void> {
  const queue: Inbound[] = [];
  if (input.first) queue.push(input.first);

  let inFlight: CancellationScope | undefined;
  let inFlightUser: string | undefined;
  let interrupted = false;

  setHandler(messageSignal, (m: Inbound) => {
    queue.push(m);
    // Another person's message waits its turn: each person has their own history of the thread
    // (D-THREAD-HISTORY), so it is not a correction of the answer in flight.
    if (inFlight && patched("steer-same-speaker") && m.user !== inFlightUser) return;
    // STEER, not queue-and-wait. Someone correcting themselves mid-answer should not have to ask
    // for the correction to be applied — the queue-with-/pop default is right for Teams and wrong
    // for a chat where the next message is usually "no, I meant…".
    if (inFlight) {
      inFlight.cancel();
      inFlight = undefined;
    }
  });

  let served = 0;
  while (served < TURNS_PER_RUN) {
    // Idle out rather than run forever: a conversation nobody is using should not hold a slot. A
    // later message simply starts a new run under the same id.
    const gotOne = await condition(() => queue.length > 0, "1 hour");
    if (!gotOne) return;

    const m = queue.shift()!;
    served++;

    try {
      await CancellationScope.cancellable(async () => {
        inFlight = CancellationScope.current();
        inFlightUser = m.user;
        await runTurn({
          agent: input.agent,
          conversation: input.conversation,
          channel: input.channel,
          text: m.text,
          user: m.user,
          fromSystem: m.fromSystem,
          mediaPaths: m.mediaPaths,
          drewOn: m.drewOn,
          afterInterruption: interrupted,
        });
        interrupted = false;
      });
    } catch (e) {
      if (isCancellation(e)) {
        // Steered. The activity's own cancellation path has already left the partial in the channel
        // labelled; we only remember it happened so the next turn is told why its context is thin.
        interrupted = true;
        continue;
      }
      // Never die silently: a turn that failed still owes the person an explanation, or they are
      // left watching a message that never finishes.
      //
      // And "no inference credential" gets its OWN explanation. "I hit an error" is true and
      // useless there: retrying cannot help, because nothing is wrong with the message — the agent
      // has nothing to answer on. The gate normally catches it first, from `auth_state`, but that
      // is a snapshot; a credential expiring between roster refreshes leaves the gate open and the
      // turn failing, and the person reads a stack-trace fragment.
      // failureReason, NOT e.message. An activity that throws arrives here as an ActivityFailure
      // whose message is the constant "Activity task failed" - the real one is on `cause`. Read
      // straight, this both printed that constant where the reason belonged AND asked
      // isNotLoggedInError about it, so no classifier change could ever have taken effect.
      const why = failureReason(e);
      // A credential problem is RECORDED as well as explained (W3): the Hub's picture of who can
      // answer is otherwise only ever updated by a login, so a subscription that lapses mid-week
      // reads as healthy until somebody happens to try signing in again.
      //
      // Carried ON the notice rather than as a second activity call, deliberately. This workflow can
      // be mid-history when the deploy lands, and an extra command in its sequence is a replay
      // non-determinism failure for every conversation that reaches this line. `authFailure` costs
      // nothing on the wire and lets the activity — which is the half that holds the roster — both
      // record the outcome and write a notice naming THIS agent's provider.
      const authFailure = isNotLoggedInError(why);
      await postNotice({
        agent: input.agent,
        conversation: input.conversation,
        channel: input.channel,
        text: authFailure ? notLoggedInNotice() : `⚠️ I hit an error and couldn't finish that — ${why.slice(0, 200)}`,
        authFailure: authFailure ? { user: m.user, reason: why } : undefined,
      }).catch(() => {});
    } finally {
      inFlight = undefined;
    }
  }

  // History bound reached. Anything still queued rides along, so no message is dropped at the seam.
  await continueAsNew<typeof conversationWorkflow>({ ...input, first: queue.shift() });
}

// --- the voice flow -----------------------------------------------------------------------------

const {
  voicePlan,
  findNewRecordings,
  processRecording,
  runSkill,
  sayVerbatim,
  dropLooks,
  dropsTold,
  tellPrivately,
  openSkillRun,
  closeSkillRun,
  skillRunStatus,
  recapTurn,
  skillsDue,
} = proxyActivities<Activities>({
  // Listing is a cheap HTTP call; processing downloads audio and runs two models. openSkillRun /
  // closeSkillRun are quick DB writes that ride the same block — the timeout is a ceiling, not a cost.
  startToCloseTimeout: "15 minutes",
  heartbeatTimeout: "60 seconds",
  retry: {
    // Enough attempts that a rate limit can actually be WAITED OUT. The transcriber throws with
    // the provider's OWN delay attached (`nextRetryDelay`), so these attempts are spaced by what
    // Groq asked for — "try again in 19m48s" — rather than by a backoff we invented and it has no
    // reason to respect. `maximumAttempts: 2` was the policy this began with, and two attempts
    // cannot survive a daily quota: the poll simply gave up and the schedule started over two
    // minutes later, forever.
    //
    // The intervals below are for everything ELSE — a transient network fault, a slow segment —
    // where nobody has told us when to come back.
    maximumAttempts: 8,
    initialInterval: "10 seconds",
    backoffCoefficient: 2,
    maximumInterval: "10 minutes",
  },
});

/** What the Skill bodies (`skillbody.ts`) need, here from Temporal. */
const skillEnv: SkillEnv = {
  act: {
    voicePlan,
    findNewRecordings,
    processRecording,
    runSkill,
    sayVerbatim,
    dropLooks,
    dropsTold,
    tellPrivately,
    openSkillRun,
    closeSkillRun,
    skillRunStatus,
    recapTurn,
    skillsDue,
  },
  sleep,
  patched,
  startedAt: () => workflowInfo().startTime.getTime(),
  startRun: async (workflowId, input) => {
    await startChild(runSkillWorkflow, { workflowId, args: [input], parentClosePolicy: ParentClosePolicy.ABANDON });
  },
  isAlreadyStarted: (e) => e instanceof WorkflowExecutionAlreadyStartedError,
  nonRetryable: (message, type) => ApplicationFailure.nonRetryable(message, type),
  isFailure: (e) => e instanceof TemporalFailure,
};

export type { PollInput, RunSkillInput, AgendaTickInput, DropsPollInput, SkillsTickInput } from "./skillbody";
export { dropRunId, agendaSlot } from "./skillbody";

export async function plaudPollWorkflow(input: PollInput): Promise<void> {
  return plaudPollBody(skillEnv, input);
}
export async function runSkillWorkflow(input: RunSkillInput): Promise<void> {
  return runSkillBody(skillEnv, input);
}
export async function dropsPollWorkflow(input: DropsPollInput): Promise<void> {
  return dropsPollBody(skillEnv, input);
}
export async function skillsTickWorkflow(input: SkillsTickInput): Promise<void> {
  return skillsTickBody(skillEnv, input);
}
export async function agendaTickWorkflow(input: AgendaTickInput): Promise<void> {
  return agendaTickBody(skillEnv, input);
}

/** The old name of `runSkillWorkflow`: a run started before the rename (D-TALENT-IS-SKILL) resumes
 *  under the type it was started with. Drop once no such run is open. */
export const runTalentWorkflow = runSkillWorkflow;

/** What a tried turn needs (CONVO-TRY-*): one turn, run like any other, whose result is what it said
 *  and did instead of anything posted. */
export interface TryTurnInput {
  agent: string;
  conversation: string;
  user: string;
  text: string;
}

/** One tried turn. Not the conversation workflow: nothing here is posted, so there is no channel to
 *  order messages in, and the caller is waiting for this one answer. The try conversation's history
 *  still carries over, because the session is keyed by its conversation and person like any other. */
export async function tryTurnWorkflow(input: TryTurnInput) {
  return await runTurn({ agent: input.agent, conversation: input.conversation, channel: "try", text: input.text, user: input.user, capture: true });
}
