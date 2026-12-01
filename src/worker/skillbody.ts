// The bodies of the Skill workflows, as plain functions over a small `env` (docs/v2/contract.md,
// "The v1 workflows and their v2 home"). `workflows.ts` runs them in Temporal and passes Temporal's own
// `sleep`, `patched`, child start and failures. The v2 worker runs the same bodies and passes plain ones.
//
// This file is in the Temporal workflow bundle, so it imports only types and pure modules. No I/O.
// The order of the calls in each body is checked by `workflows.golden.test.ts`.
import type { Duration } from "@temporalio/common";
import type { Activities } from "./activities";
import { failureReason } from "../turnfailure";
import { isFinalLaunch, itemKeyOf, recordingKey, skillGate } from "./recordingkey";

/** What the bodies need from whatever runs them. */
export interface SkillEnv {
  /** The activities the bodies call. */
  act: Pick<Activities, "voicePlan" | "findNewRecordings" | "processRecording" | "runSkill" | "sayVerbatim" | "dropLooks" | "dropsTold" | "tellPrivately" | "openSkillRun" | "closeSkillRun" | "skillRunStatus" | "recapTurn" | "skillsDue">;
  /** v2: the run record of a per-person recording is one for each person (the item key holds the person). v1 (absent) keeps one record for a recording id, as its golden tests say. */
  recordPerPerson?: boolean;
  sleep(duration: Duration): Promise<void>;
  /** Temporal's `patched`: a body that began before a change replays the way it began. */
  patched(id: string): boolean;
  /** When the tick started, in ms. */
  startedAt(): number;
  /** Starts a run of a Skill as a run of its own, under `workflowId`. Throws what `isAlreadyStarted` knows when that run exists. */
  startRun(workflowId: string, input: RunSkillInput): Promise<void>;
  isAlreadyStarted(e: unknown): boolean;
  /** A failure that is not tried again. */
  nonRetryable(message: string, type: string): Error;
  /** Is this already a failure with its own type, to pass on as it is? */
  isFailure(e: unknown): boolean;
}

export interface PollInput {
  /** Roster name of the agent whose second brain receives the recaps. */
  agent: string;
  /** Which meeting-recap copy this poll is for, when it is not the first: its own logins, its own
   *  runs (SKILL-SEVERAL-INSTANCES-SCHEDULED). Absent = the first, exactly as before copies. */
  copy?: string;
  /** Slack user id to notify. */
  notify: string;
  /** Kept for compatibility with schedules created before the interval moved to the schedule
   *  itself. Unused: the cadence is the schedule's, which is the point of using one. */
  everySeconds?: number;
  /** At most this many recordings in one tick. Absent means all of them, which is the right
   *  default for a flow that has been keeping up.
   *
   *  It exists for the BACKLOG. Nine unprocessed meetings is the moment to see one land correctly
   *  before committing the rest of a daily quota to the other eight — and `temporal schedule
   *  trigger` with this set to 1 is how you do that without editing anything. Whatever is left is
   *  still there on the next tick; nothing is skipped, only deferred. */
  maxPerRun?: number;
  /** Restrict this run to ONE recording, by id or by stamp (`2026-09-08-1422`).
   *
   *  For measuring and for repair, not for the schedule. The poll takes the newest first, which is
   *  the right default and the wrong thing when you want to send a known five minutes of audio at a
   *  metered API and compare the answer against the provider's dashboard. */
  only?: string;
}

/**
 * ONE pass: find the finished recordings nobody has filed yet, and file them.
 *
 * A Temporal SCHEDULE drives this now, not a timer loop inside the workflow. The loop was the wrong
 * call and the reason it was wrong is worth keeping: I justified it with "a schedule would create an
 * execution every few minutes forever", which is precisely what schedules are for and what
 * retention handles. The test that actually matters is whether the workflow carries state between
 * iterations — and it does not. "Has this been published?" is answered from the git checkout and
 * the floor comes from configuration, so there was nothing for a long-lived execution to hold.
 *
 * What the loop cost was operational. Stopping it meant terminating a running workflow and
 * restarting a pod; a schedule has a pause button. Changing the interval meant a deploy. Not
 * double-processing meant care in the code; a schedule has an overlap policy. And the history had
 * to be bounded by hand with continueAsNew, which is complexity that only existed because of the
 * loop.
 *
 * So this is now what one tick does, and nothing else.
 */
export async function plaudPollBody(env: SkillEnv, input: PollInput): Promise<void> {
  const { voicePlan, findNewRecordings, processRecording, sayVerbatim, skillRunStatus } = env.act;
  // WHICH SKILL this agent's voice flow runs, read once per tick — its name and version, for the
  // run record and for resolving the code. The poll's job — find what is new, say it landed, dedup —
  // is the same for any Skill; the Skill's `run` (for the Plaud Skill, `processRecording`) is what
  // actually files the recap, in the child workflow below.
  const plan = await voicePlan({ agent: input.agent });

  let found: { id: string; title: string; stamp: string; minutes: number; user?: string; notify?: string }[] = [];
  try {
    found = await findNewRecordings(input.copy ? { agent: input.agent, copy: input.copy } : { agent: input.agent });
  } catch (e) {
    // A dead Plaud token is the expected failure — it expires every 24h. Say so, once, and let the
    // schedule try again on its own cadence rather than swallowing it.
    await sayVerbatim({
      agent: input.agent,
      user: input.notify,
      text: `⚠️ I can't reach your Plaud account — ${failureReason(e).slice(0, 150)}`,
      // ONCE A DAY, not once an hour. The schedule keeps retrying every couple of minutes (right —
      // the credential could come back at any time, and a successful poll silences this on its own),
      // but a person can only act on "reconnect Plaud" once. Hourly was still noise for a token that
      // stays dead for days; a day between reminders is the least that is still a reminder.
      onceMinutes: 1440,
    }).catch(() => {});
    throw e;
  }

  const picked = input.only ? found.filter((r) => r.id === input.only || r.stamp === input.only) : found;
  if (input.only && picked.length === 0) {
    console.log(`recap: ${input.agent} — nothing unpublished matches "${input.only}"; ${found.length} candidate(s)`);
  }
  const batch = input.maxPerRun && input.maxPerRun > 0 ? picked.slice(0, input.maxPerRun) : picked;
  if (batch.length < found.length) {
    console.log(`recap: ${input.agent} — taking ${batch.length} of ${found.length}; the rest wait for the next tick`);
  }

  for (const rec of batch) {
    // Who hears about THIS recording: the member whose account it came from, when the poll fanned
    // out over per-member accounts, else the poll's own `notify`. For every tenant that has not gone
    // per-person `rec.notify` is undefined, so this is `input.notify` exactly as before.
    const notify = rec.notify || input.notify;
    // The recording's KEY — what the run record and the workflow id are keyed on. Not the source's id
    // of the day: Plaud renamed every id once and the checkout-based check above saw a new recording
    // in each. The durable record is the second, id-proof answer to "have we been here before".
    const key = recordingKey(rec.id);
    // The record is one for each person on a per-person agent (two people can share a recording id); the shared account keeps `key`.
    const itemKey = itemKeyOf(rec.id, env.recordPerPerson && rec.user ? notify : undefined);

    // ONE durable decision per item, before anything is said or spent. The checkout says "not filed"
    // for a recording that was skipped on purpose (no speech), for one whose page is not in this
    // checkout yet, and for one that has failed all day; the run record tells those apart. A filed
    // item is never launched again; one past its launch budget is left for a person; the rest go to
    // the child, which announces ONLY on the first launch — so a recording is announced once, not
    // once per relaunch (fourteen times, the day the GPU route was down).
    const prior = await skillRunStatus(
      input.copy ? { agent: input.agent, skill: plan.skill.name, instance: input.copy, itemKey } : { agent: input.agent, skill: plan.skill.name, itemKey },
    );
    const gate = skillGate(prior);
    if (gate === "skip-done") continue;
    if (gate === "skip-given-up") {
      console.log(`recap: ${input.agent} — “${rec.title}” has failed ${prior?.attempts} launches; leaving it for a person (!skill again)`);
      continue;
    }

    // Hand this ONE recording to the Skill, as an independent CHILD workflow. Child, not inline, for
    // two reasons: a 112-minute meeting must not hold the poll tick open (and with overlap SKIP,
    // block the next one), and each run wants to be its own retryable, inspectable execution in the
    // Temporal UI — the visibility whose absence produced 611 attempts.
    //
    // ABANDON so the run OUTLIVES the poll tick that started it. Deterministic workflowId IS the
    // dedup: a re-tick that lands while this recording is still being processed is rejected here
    // rather than starting a second run of the same meeting.
    try {
      // A recording id is only unique within an account, so a per-member run keys its id on the
      // member too — else two members' recordings sharing an id would dedup against each other.
      // The shared account (no user) keeps the original shape, so an in-flight run across a deploy
      // is still recognised.
      await env.startRun(`skill:${input.agent}${input.copy ? `~${input.copy}` : ""}${rec.user ? `:${rec.user}` : ""}:${key}`, {
            agent: input.agent,
            skill: plan.skill.name,
            version: plan.skill.version,
            itemKey,
            // The handle the Skill FETCHES with — the source's current id, which may differ from
            // the key it is remembered under.
            recordingId: rec.id,
            title: rec.title,
            minutes: rec.minutes,
            notify,
            user: rec.user,
            ...(input.copy ? { instance: input.copy } : {}),
          });
    } catch (e) {
      // Already running under this id: the previous tick's run for this recording has not finished.
      // That is the dedup working, not an error — leave it to finish.
      if (env.isAlreadyStarted(e)) {
        console.log(`recap: ${input.agent} — “${rec.title}” already has a skill run in flight; leaving it`);
      } else {
        throw e;
      }
    }
  }
}


// --- run a Skill ------------------------------------------------------------------------------

export interface RunSkillInput {
  agent: string;
  /** Which Skill, by name — the installed voice Skill (the Plaud Skill, `meeting-recap`). */
  skill: string;
  /** Which instance of it (SKILL-SEVERAL-INSTANCES): its settings and its run record. Absent = the first. */
  instance?: string;
  /** The one item this run is for — a recording's KEY (`recordingKey`). Every run is exactly ONE
   *  item; the fan-out lives in the poll, not in the Skill. */
  itemKey: string;
  /** The id the Skill fetches the recording with — the source's current id, which is not always
   *  the key it is remembered under. Defaults to `itemKey` for callers that predate the split. */
  recordingId?: string;
  /** For the one-time acknowledgement, which this workflow now owns (see below). Absent for an
   *  on-demand run, which says nothing until it is done. */
  title?: string;
  minutes?: number;
  /** The Skill's version, pinned by the caller, for the run record. */
  version: number;
  notify?: string;
  /** Where what the Skill SAYS is announced, instead of privately to `notify`. `notify` stays the
   *  person either way: what is about their account - a login the site refused - is theirs alone. */
  channel?: string;
  /** The member whose Plaud account this recording came from, when the poll fanned out per-person;
   *  undefined for the shared account. Threaded into `processRecording`, which attributes it. */
  user?: string;
  /** Bypass the recording-level idempotency guard and re-run an already-`done` item. The poll never
   *  sets this (a filed recording should stay filed); the on-demand `!skill <name> <id> again`
   *  does, for the deliberate "recap that one again" — a fresh run, a fresh announcement. */
  force?: boolean;
  /** WHAT started this run: its own schedule, somebody typing `!skill`, or a button in the Hub.
   *  Recorded on the `skill_run` row, because "why did this run" is otherwise unanswerable after
   *  the fact — and the three have very different implications when one of them is failing.
   *  Defaults to `schedule`, which is the caller that does not pass it. */
  trigger?: "schedule" | "command" | "hub";
  /** WHO asked, when a person did — an opaque account id from the Hub. Passed through and recorded,
   *  never interpreted: this worker has no user table and should not pretend to. */
  requestedBy?: string;
}

/**
 * ONE workflow per recording, for the installed Skill.
 *
 * There is no interpreter and no step engine: a Skill is CODE, and the Plaud Skill's code is the
 * proven pipeline (`processRecording`). This workflow is the thin durable wrapper around that run —
 * retries, backoff, per-run history and the Temporal UI come for free from Temporal, and the
 * skill_run record makes "is this failing, or has nobody looked at it yet" answerable, which
 * nothing could answer before (the 611-attempts lesson).
 */
export async function runSkillBody(env: SkillEnv, input: RunSkillInput): Promise<void> {
  const { processRecording, runSkill, sayVerbatim, openSkillRun, closeSkillRun, skillRunStatus, recapTurn } = env.act;
  const { sleep, patched } = env;
  // Recording-level idempotency guard. A prior `done` means this item is already filed, so a re-run
  // would re-pay transcription + inference only to have the CLI's publish step discard it as already
  // present — the same work, the same cost, for nothing. The workflowId dedup above only catches a
  // run still IN FLIGHT; this catches one that already FINISHED (a re-tick after retention, or an
  // on-demand re-ask). `force` is the deliberate "recap it again". The read fails OPEN (returns
  // undefined on any error), so this can only skip a genuinely-done item, never block a new one.
  const prior = await skillRunStatus({ agent: input.agent, skill: input.skill, instance: input.instance, itemKey: input.itemKey });
  const gate = skillGate(prior, input.force);
  if (gate === "skip-done") {
    console.log(`recap: ${input.agent} — “${input.itemKey}” already filed (skill_run done); skipping re-run`);
    return;
  }
  if (gate === "skip-given-up") {
    console.log(`recap: ${input.agent} — “${input.itemKey}” is past its launch budget; not run again`);
    return;
  }

  // The durable record whose absence produced 611 attempts for 4 published recaps. Opened BEFORE the
  // run, so "being worked on" is a state that exists at all — which it never was. Best-effort inside
  // the activity: a missing row never stops a recording.
  await openSkillRun({
    agent: input.agent,
    skill: input.skill,
    instance: input.instance,
    itemKey: input.itemKey,
    version: input.version,
    trigger: input.trigger ?? "schedule",
    requestedBy: input.requestedBy,
    // WHO the run is FOR, which is a different person from `requestedBy` whenever somebody presses
    // run-now on a teammate's recording. `user` is the member whose account the item came from;
    // `notify` is the fallback for a run keyed to whoever is being told (the agenda brief).
    forUser: input.user || input.notify || undefined,
  });

  // Say it landed — ONCE, on the first launch of this item, after the record that will remember it
  // is open. It used to be said by the poll before every launch, and a recording that was relaunched
  // fourteen times through an outage was announced fourteen times. A relaunch says nothing: the
  // person was told the first time and has heard nothing since only because it is not done yet.
  if (gate === "first" && input.notify && input.title) {
    const m = input.minutes ?? 0;
    await sayVerbatim({
      agent: input.agent,
      user: input.notify,
      text: `I've got a new recording — “${input.title}”, ${m} minute${m === 1 ? "" : "s"}. Processing it now; I'll send the highlights shortly.`,
    }).catch(() => {});
  }

  // meeting-recap is a PROMPT (D-JOBS-ARE-PROMPTS): the agent is asked to recap the recording on the
  // person's behalf and does it with the tools the skill brings; the file tool closes this run as done.
  // The post hook is this wait — it reads the record, nudges once, and fails with a reason rather
  // than leaving a recording silently unfiled (RECAP-JOB-POST-HOOK).
  // `patched`: a run already under way when this shipped replays the way it began.
  if (input.skill === "meeting-recap" && input.notify && patched("recap-is-a-prompt")) {
    const job = { agent: input.agent, notify: input.notify, instance: input.instance, recordingId: input.recordingId ?? input.itemKey, user: input.user, title: input.title, minutes: input.minutes };
    const filed = async (checks: number) => {
      for (let i = 0; i < checks; i++) {
        await sleep("30 seconds");
        const st = await skillRunStatus({ agent: input.agent, skill: input.skill, instance: input.instance, itemKey: input.itemKey });
        if (st?.status === "done") return true;
      }
      return false;
    };
    try {
      await recapTurn(job);
      if (await filed(30)) return;
      await recapTurn({ ...job, nudge: true });
      if (await filed(20)) return;
      // A FAILURE, not an Error: a plain Error thrown in workflow code fails the workflow TASK, which
      // Temporal retries forever — the run replayed to this line every few seconds for days and held
      // its workflow id, so a re-run was refused as "already running" (RUN-FAILS-ONCE).
      throw env.nonRetryable("the agent was asked twice and did not file the recap", "RecapNotFiled");
    } catch (e) {
      await closeSkillRun({ agent: input.agent, skill: input.skill, instance: input.instance, itemKey: input.itemKey, status: "failed", error: failureReason(e).slice(0, 500) }).catch(() => {});
      if (input.force || isFinalLaunch(prior)) {
        await sayVerbatim({ agent: input.agent, user: input.notify, text: `⚠️ I couldn't finish a recording — ${failureReason(e).slice(0, 200)}` }).catch(() => {});
      }
      throw env.isFailure(e) ? e : env.nonRetryable(failureReason(e).slice(0, 500), "RecapFailed");
    }
  }

  try {
    // CUT OVER to the self-contained Skill CLI (spawned via the capability plane). `processRecording`
    // remains for a one-line revert: swap `runSkill` back to it and restart the worker. The announce
    // is the Skill's steer, run as a real agent turn inside runSkill — same behaviour as before.
    const outcome = await runSkill({
      agent: input.agent,
      notify: input.notify ?? "",
      item: input.recordingId ?? input.itemKey,
      user: input.user,
      skill: input.skill,
      instance: input.instance,
      channel: input.channel,
    });
    void processRecording; // kept importable for the revert; see above
    // WHAT the run produced, recorded alongside the fact that it finished (W4). The run list used to
    // say only "done", which answers "did it work" and not "what did it say" — so the only way to
    // see what a Skill actually produced was to go and find the Slack message it produced it in.
    await closeSkillRun({
      agent: input.agent,
      skill: input.skill,
      instance: input.instance,
      itemKey: input.itemKey,
      status: "done",
      result: outcome?.summary ? { summary: outcome.summary, links: outcome.links } : undefined,
    });
  } catch (e) {
    // Recorded, then rethrown. Temporal owns the retry; this record owns the ANSWER to "is this
    // failing, or has nobody looked at it yet".
    await closeSkillRun({
      agent: input.agent,
      skill: input.skill,
      instance: input.instance,
      itemKey: input.itemKey,
      status: "failed",
      error: failureReason(e).slice(0, 500),
    }).catch(() => {});
    // The person was told "processing it now; highlights shortly", so a run that gives up for good
    // owes them a word — the precise silent failure this whole layer exists to end. But ONLY the
    // launch that spends the last of the budget says it: the poll relaunches a failed item quietly
    // until then, and one warning per relaunch was the other half of the outage-day noise. A forced
    // re-run is a person watching; it always reports.
    if (input.notify && (input.force || isFinalLaunch(prior))) {
      await sayVerbatim({
        agent: input.agent,
        user: input.notify,
        text: `⚠️ I couldn't finish processing a recording — ${failureReason(e).slice(0, 200)}`,
      }).catch(() => {});
    }
    throw e;
  }
}

// --- the agenda brief --------------------------------------------------------------------------

export interface AgendaTickInput {
  agent: string;
  /** Who the brief is for, and on whose subscription it is written (per-person agents). */
  notify: string;
  /** The agenda-brief Skill's version, pinned by the schedule that starts this. */
  version: number;
}

export interface DropsPollInput {
  agent: string;
  /** The drop-watch Skill's version, pinned by the schedule that starts this. */
  version: number;
  /** Where new drops are announced, when the grant names a channel (DROPS-IN-A-CHANNEL). */
  channel?: string;
}

/** PURE: the run a drop's announcement is — one per person per drop, however often it is seen. */
export function dropRunId(agent: string, user: string, dropId: string): string {
  return `skill:${agent}:${user}:drop-${dropId.replace(/[^A-Za-z0-9_-]/g, "_")}`;
}

/**
 * One scheduled look at LOREALISTAR (drop-watch.md in Tonoman Cloud). The runtime looks for everyone
 * who has connected a login; what each should hear about the watch itself is said to them privately;
 * and each NEW drop becomes one run of the drop-watch Skill — a `skill_run`, a page, and the
 * site's own figures said as given. A drop is marked told only once its run has been started, so a
 * worker that stops in between never loses one; started twice, it is the same run.
 */
export async function dropsPollBody(env: SkillEnv, input: DropsPollInput): Promise<void> {
  const { dropLooks, dropsTold, tellPrivately } = env.act;
  for (const look of await dropLooks({ agent: input.agent })) {
    // The person the login is theirs; a copy's login key (`lorealistar-2:U…`) is not a Slack id.
    const person = look.person ?? look.user;
    for (const text of [look.notice, look.alive]) if (text) await tellPrivately({ agent: input.agent, user: person, text });
    const started: string[] = [];
    for (const d of look.news) {
      try {
        await env.startRun(dropRunId(input.agent, look.user, d.id), { agent: input.agent, skill: "drop-watch", ...(look.instance ? { instance: look.instance } : {}), version: input.version, itemKey: `drop-${d.id}`, recordingId: `drop-${d.id}`, notify: person, user: person, channel: look.channel ?? input.channel });
        started.push(d.id);
      } catch (e) {
        // Already started — by a look just before this one — is started.
        if (env.isAlreadyStarted(e)) started.push(d.id);
        else throw e;
      }
    }
    if (started.length) await dropsTold({ agent: input.agent, user: look.user, ids: started });
  }
}

/** PURE: the slot a brief belongs to — its scheduled minute, in UTC. One brief per slot: a re-fire of
 *  the same minute (a schedule catching up after a restart) is the same run, not a second message. */
export interface SkillsTickInput {
  agent: string;
}

/**
 * The agent's one clock (D-ONE-CLOCK-PER-AGENT). One Temporal schedule per agent fires at the recap
 * poll's interval and at each agenda time; each firing asks which skill copies are due and runs them —
 * every meeting-recap copy polls its own logins, an agenda-brief copy whose time this is sends its
 * brief. A second copy of a skill is therefore scheduled like the first, with no schedule of its own.
 */
export async function skillsTickBody(env: SkillEnv, input: SkillsTickInput): Promise<void> {
  const { skillsDue } = env.act;
  const at = env.startedAt();
  const due = await skillsDue({ agent: input.agent, at });
  for (const copy of due.recaps) {
    try {
      await plaudPollBody(env, { agent: input.agent, notify: due.notify, ...(copy !== "meeting-recap" ? { copy } : {}) });
    } catch (e) {
      // One copy's dead login must not stop another's recordings, or the agenda.
      console.log(`skills: ${input.agent} — ${copy} could not look for recordings: ${failureReason(e).slice(0, 200)}`);
    }
  }
  const slot = agendaSlot(at);
  for (const copy of due.agendas) {
    const item = `agenda-${slot}`;
    try {
      // The first copy keeps the id it always had, so a brief already started is recognised.
      await env.startRun(`skill:${input.agent}:${copy}:${slot}`, {
            agent: input.agent,
            skill: "agenda-brief",
            ...(copy !== "agenda-brief" ? { instance: copy } : {}),
            version: due.agendaVersion,
            itemKey: item,
            recordingId: item,
            notify: due.notify,
            user: due.notify || undefined,
          });
    } catch (e) {
      if (!(env.isAlreadyStarted(e))) throw e;
    }
  }
}

export function agendaSlot(startMs: number): string {
  return new Date(Math.floor(startMs / 60_000) * 60_000).toISOString().slice(0, 16);
}

/**
 * One scheduled agenda brief. A time-of-day schedule starts this; it names the slot and hands the run
 * to `runSkillWorkflow` as a child, so a brief gets exactly what a recap gets — a `skill_run` row,
 * retries, and the announcement as a real turn in the agent's channel.
 */
export async function agendaTickBody(env: SkillEnv, input: AgendaTickInput): Promise<void> {
  const slot = agendaSlot(env.startedAt());
  const item = `agenda-${slot}`;
  try {
    await env.startRun(`skill:${input.agent}:agenda-brief:${slot}`, {
          agent: input.agent,
          skill: "agenda-brief",
          version: input.version,
          itemKey: item,
          recordingId: item,
          notify: input.notify,
          user: input.notify || undefined,
        });
  } catch (e) {
    if (!(env.isAlreadyStarted(e))) throw e;
  }
}
