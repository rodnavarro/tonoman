// Runs `skill_run` work items: the same Skill bodies v1 runs as Temporal workflows (`skillbody.ts`),
// here as plain functions over a plain environment.
//   - A schedule's tick makes an item whose `body` is `skills-tick`, `agenda-tick`, `drops-poll` or
//     `plaud-poll`, with the schedule's `input`.
//   - A body that starts the run of one item (`env.startRun`) makes a new item, `run-skill`, through
//     runtime-api. A run whose workflow id is still queued or running is "already started", as in v1.
import { runSkillBody, plaudPollBody, dropsPollBody, skillsTickBody, agendaTickBody, type SkillEnv } from "../../worker/skillbody";
import { AlreadyStarted, SkillRunRefusedError, type WorkItem, type WorkResult } from "./client";
import { withHarnessEnv } from "../../harness/turnharnessenv";
import { withPlaudAccount, type PlaudOverlay } from "../../worker/voiceoverlay";
import { turnTokenEnv } from "./harnessenv";
import type { HandlerContext } from "./loop";

/** A failure that is not tried again: the v2 form of Temporal's `ApplicationFailure.nonRetryable`. */
export class SkillFailure extends Error {
  constructor(message: string, readonly type: string) {
    super(message);
    this.name = type;
  }
}

/** PURE: a Temporal-style duration ("30 seconds", "5 minutes", or a number of ms) in ms. */
export function parseDuration(d: string | number): number {
  if (typeof d === "number") return d;
  const m = /^\s*(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?|h|hours?)\s*$/i.exec(d);
  if (!m) throw new Error(`unknown duration "${d}"`);
  const n = Number(m[1]);
  const u = m[2].toLowerCase();
  if (u.startsWith("ms") || u.startsWith("milli")) return n;
  if (u.startsWith("h")) return n * 3_600_000;
  if (u.startsWith("m")) return n * 60_000;
  return n * 1000;
}

/** What the worker's runtime gives a Skill body. */
export interface SkillRuntime {
  /** The activities the bodies call (the same ones v1 calls through Temporal). */
  skillActs(): Promise<SkillEnv["act"]>;
  /** Starts a run as its own item. Throws `AlreadyStarted` when that run is still open. */
  startSkillRun(workflowId: string, run: Record<string, unknown>, parent?: string): Promise<void>;
  /** For a per-person agent: the poll runs to start, one for each person with a connected Plaud login (plaudpersons.ts). Undefined for any other agent. */
  /** The Plaud login that THIS work item reads, from Tonoman Cloud with the item's own turn token: for the poll or the run of one person (`person`), or the agent's shared login. Undefined: this agent has no Plaud login in the roster, nothing to overlay. `"not_connected"`: it has, but this item's login cannot be had (not connected, or expired). */
  plaudLogin?(agent: string, person?: string): Promise<PlaudOverlay | undefined | "not_connected">;
  personPolls?(agent: string, input: Record<string, unknown>): Promise<{ runs: { workflowId: string; run: Record<string, unknown> }[]; skipped: { accountId: string; why: string }[] } | undefined>;
}

/** `parent` is the work item that runs this body: a run it starts names it, and runtime-api works out the depth from it (skillruns.ts). */
export function makeSkillEnv(rt: SkillRuntime, act: SkillEnv["act"], signal: AbortSignal, startedAt = Date.now(), parent?: string): SkillEnv {
  return {
    act,
    recordPerPerson: true,
    sleep: (d) =>
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, parseDuration(d as string | number));
        signal.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
      }),
    patched: () => true, // v2 has no history that began before a change
    startedAt: () => startedAt,
    startRun: (workflowId, input) => rt.startSkillRun(workflowId, input as unknown as Record<string, unknown>, parent),
    isAlreadyStarted: (e) => e instanceof AlreadyStarted,
    nonRetryable: (message, type) => new SkillFailure(message, type),
    isFailure: (e) => e instanceof SkillFailure,
  };
}

const BODIES = {
  "run-skill": runSkillBody,
  "plaud-poll": plaudPollBody,
  "drops-poll": dropsPollBody,
  "skills-tick": skillsTickBody,
  "agenda-tick": agendaTickBody,
} as const;

export async function runSkillItem(rt: SkillRuntime, item: WorkItem, ctx: HandlerContext): Promise<WorkResult> {
  const p = item.payload as { body?: keyof typeof BODIES; input?: Record<string, unknown>; scheduledAt?: string; turnToken?: string; cloudApiUrl?: string };
  const body = p.body && BODIES[p.body];
  if (!body) return { state: "failed", error: `harness_error: no Skill body "${String(p.body)}"` };
  try {
    // A tick runs for the time it was scheduled, not for the time a busy worker took it (v1: the workflow start).
    const scheduled = p.scheduledAt ? Date.parse(p.scheduledAt) : NaN;
    // The tick of a per-person agent starts one poll for each person, and does nothing else. A poll of ONE person never does this (see `isPersonRun`): it would start the others again, without end.
    if (p.body === "plaud-poll" && rt.personPolls && !isPersonRun(p)) {
      const agent = String((p.input as { agent?: unknown } | undefined)?.agent ?? (p as { agent?: unknown }).agent ?? "");
      const out = agent ? await fanOut(rt, agent, p.input ?? {}, item.id, tickOf(scheduled)) : undefined;
      if (out) return { state: "done", result: out };
    }
    const env = makeSkillEnv(rt, await rt.skillActs(), ctx.signal, Number.isFinite(scheduled) ? scheduled : Date.now(), item.id);
    // The bodies take their own input types. The schedule or the starter made the input.
    // A skill reaches Cloud's API with the token of this work item: the harness runs it starts get the two variables (turn token, see turnTokenEnv).
    await withHarnessEnv(turnTokenEnv(p), async () => {
      // The Plaud login this item reads (a recap's poll or run): from Cloud, for this item (voiceoverlay.ts). Nothing for any other body.
      const inp = (p.input ?? {}) as { agent?: unknown; person?: unknown; user?: unknown; skill?: unknown };
      // `skills-tick` runs the poll of each due recap copy inline (skillbody.ts), so it reads the shared login too. A missing login must not fail the tick (the agenda copies run in it): the poll's own per-copy catch says it.
      // A tick reads the login only when a recap copy is due (a tick of an agenda-only minute makes no Cloud call).
      // The answer is kept: the body asks the same question and must not run a second time.
      let dueAnswer: ReturnType<SkillEnv["act"]["skillsDue"]> | undefined;
      // On the tick of a per-person agent the recap copies are not polled inline (there is no person here, so no login): the poll of each person is started, and only the agenda stays in the tick.
      const tickEnv: SkillEnv =
        p.body === "skills-tick"
          ? {
              ...env,
              act: {
                ...env.act,
                skillsDue: (i) =>
                  (dueAnswer ??= (async () => {
                    const due = await env.act.skillsDue(i);
                    if (!rt.personPolls || !due.recaps.length || !agentOf(p, inp)) return due;
                    let perPerson = false;
                    for (const copy of due.recaps) {
                      const out = await fanOut(rt, agentOf(p, inp), { ...(copy !== "meeting-recap" ? { copy } : {}), notify: due.notify }, item.id, tickOf(scheduled));
                      if (!out) break;
                      perPerson = true;
                    }
                    if (!perPerson) return due;
                    return { ...due, recaps: [] };
                  })()),
              },
            }
          : env;
      const tickDue = p.body === "skills-tick" && agentOf(p, inp) ? (await tickEnv.act.skillsDue({ agent: agentOf(p, inp), at: env.startedAt() })).recaps.length > 0 : false;
      const plaudItem = p.body === "plaud-poll" || tickDue || (p.body === "run-skill" && (inp.skill === "meeting-recap" || typeof inp.user === "string"));
      const agent = agentOf(p, inp);
      const login = plaudItem && rt.plaudLogin && agent ? await rt.plaudLogin(agent, typeof inp.person === "string" ? inp.person : typeof inp.user === "string" ? inp.user : undefined) : undefined;
      if (login === "not_connected" && p.body !== "skills-tick") throw new SkillFailure("the Plaud login of this item is not connected (reconnect it in the Hub)", "plaud_not_connected");
      await withPlaudAccount(login === "not_connected" ? undefined : login, () => (body as (e: SkillEnv, i: never) => Promise<void>)(tickEnv, (p.input ?? {}) as never));
    });
    return ctx.signal.aborted ? { state: "cancelled" } : { state: "done" };
  } catch (e) {
    // v1 records the failure on the Skill's own run record and rethrows (Temporal owns the retry). The
    // item ends `failed`; the poll that made it starts the next one.
    if (ctx.signal.aborted) return { state: "cancelled" };
    return { state: "failed", error: `harness_error: ${(e as Error).message.slice(0, 500)}` };
  }
}

/** The minute of a tick, the part of the key that says which tick it was. */
function tickOf(scheduledMs: number): string {
  return new Date(Math.floor((Number.isFinite(scheduledMs) ? scheduledMs : Date.now()) / 60_000) * 60_000).toISOString().slice(0, 16);
}

/** A poll of ONE person: its input holds `person` (the account), or its id is a person's (`plaud-poll:<agent>:[<copy>:]<account>`). It must never start the polls of the others. */
function isPersonRun(p: { input?: Record<string, unknown>; workflowId?: unknown }): boolean {
  return (typeof p.input?.person === "string" && p.input.person.length > 0) || (typeof p.workflowId === "string" && p.workflowId.startsWith("plaud-poll:"));
}

/** Starts the poll of each person of a per-person agent. Undefined when the agent is not one. A run that is still open is left alone (and said). */
async function fanOut(rt: SkillRuntime, agent: string, input: Record<string, unknown>, parent: string, tick: string): Promise<{ started: string[]; alreadyRunning: string[]; skipped: { accountId: string; why: string }[]; refused: { person: string; why: string }[] } | undefined> {
  const plan = await rt.personPolls?.(agent, input);
  if (!plan) return undefined;
  const started: string[] = [];
  const alreadyRunning: string[] = [];
  const refused: { person: string; why: string }[] = [];
  for (const r of plan.runs) {
    try {
      // The key is (agent, skill, person, copy, tick): the same tick never starts the same person twice, whatever the state of the first run.
      await rt.startSkillRun(r.workflowId, { ...r.run, idempotencyKey: `${agent}:plaud-poll:${String(r.run.user)}:${String(r.run.copy ?? "")}:${tick}` }, parent);
      started.push(String(r.run.user));
    } catch (e) {
      if (e instanceof AlreadyStarted) {
        alreadyRunning.push(String(r.run.user));
        continue;
      }
      // One person's start that is refused (a guard, or an error) must not stop the others, nor the agenda of the same tick. Only the code is kept: never the message.
      refused.push({ person: String(r.run.user), why: e instanceof SkillRunRefusedError && e.code ? e.code : "start_failed" });
    }
  }
  if (refused.length) console.log(`skills: ${agent} — ${refused.length} person poll(s) not started (${[...new Set(refused.map((x) => x.why))].join(", ")})`);
  return { started, alreadyRunning, skipped: plan.skipped, refused };
}

function agentOf(p: { body?: string }, inp: { agent?: unknown }): string {
  // The tick body reads `input.agent` only, so the tick's pre-call and its login use that one value, never `payload.agent`.
  return String(p.body === "skills-tick" ? (inp.agent ?? "") : (inp.agent ?? (p as { agent?: unknown }).agent ?? ""));
}
