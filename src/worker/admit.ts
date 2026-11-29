// The gates before a turn (docs/v2/contract.md, "Seam 2").
//
// Between a received message and the start of a turn, the worker runs these steps in this order:
//   1. the access check (the speaker gate),
//   2. the policy check,
//   3. a login code pasted into the private conversation it was offered in,
//   4. a `!command`,
//   5. the login gate (`per_user` credential files, or the agent's `auth_state`).
// Each step that stops a message says what it has to say in the channel itself. A stopped message
// starts no turn.
//
// This function holds the steps and their order. v1 calls it before `signalWithStart`. The v2 worker
// calls it when it claims a turn, before it runs the harness, because the credential files are in the
// worker's homes. Each gate then stays in one place.
import type { AgentConfig } from "../config";
import type { Connector, Envelope } from "../core/contracts";

export interface AdmitAgent {
  cfg: AgentConfig;
  conn: Connector;
}

/** `noticeLimiter()` from speakergate: says a notice once in a while, not at every message. */
export interface Limiter {
  shouldSay(agent: string, conversation: string, user: string): boolean;
}

export interface AdmitDeps<A extends AdmitAgent> {
  hasAccess(name: string, a: A, user: string, identity?: Envelope["identity"]): Promise<boolean>;
  noticeFor(name: string, a: A, user: string): string;
  unknownNotice: Limiter;
  /** The tenant's policy check. Absent where there is no registry to ask. */
  policies?: { check(agent: string, who: { slackUserId: string }): Promise<{ ok: true } | { ok: false; notice: string }> };
  policyNotice: Limiter;
  /** Logins offered in a private conversation, where the code is pasted back. */
  pastedLogins: Map<string, { owner: string | undefined; until: number }>;
  looksLikeCode(text: string): boolean;
  submitPastedCode(agent: string, conversation: string, owner: string | undefined, user: string, code: string): Promise<boolean>;
  /** Undefined when the text is not a command. */
  parseCommand(text: string): unknown;
  /** The text to post, `""` when the command already said its piece, `null` when it is not one of ours. */
  runCommand(agent: string, conversation: string, cmd: unknown, user: string): Promise<string | null>;
  /** Does this person have their own login for a `per_user` agent? */
  hasOwnLogin(a: A, user: string): Promise<boolean>;
  /** Asks for a login in the channel. `user` is set only on a per-person agent. `speaker` is who is asked. */
  askLogin(agent: string, label: string, conversation: string, user: string | undefined, speaker: string): Promise<boolean>;
  providerLabelOf(a: A): string;
}

export type Admission = { admitted: true } | { admitted: false; why: "no_access" | "policy" | "pasted_code" | "command" | "login" };

/** Runs the gates for one message. */
export async function admit<A extends AdmitAgent>(deps: AdmitDeps<A>, name: string, a: A, env: Envelope): Promise<Admission> {
  const say = (text: string) => a.conn.reply(env.conversation).send(text).catch(() => {});
  // Said privately where the channel allows, in the conversation where it does not.
  const sayPrivately = async (text: string) => {
    const conn = a.conn as Connector & { postEphemeral?: (conversation: string, user: string, text: string) => Promise<boolean> };
    const privately = await conn.postEphemeral?.(env.conversation, env.user, text).catch(() => false);
    if (!privately) await say(text);
  };

  // Someone without access to the agent reaches nothing (AGENTACCOUNT-ACCESS-IS-GRANTED): not
  // a command, not a login prompt, not a turn. Checked first, from what the registry granted,
  // so it costs nothing; they are told their Slack id and whom to ask.
  if (!(await deps.hasAccess(name, a, env.user, env.identity))) {
    if (deps.unknownNotice.shouldSay(name, env.conversation, env.user)) await sayPrivately(deps.noticeFor(name, a, env.user));
    console.log(`worker: ${name} — ${env.user} has no access to this agent; nothing run`);
    return { admitted: false, why: "no_access" };
  }

  // Someone who has not acknowledged the tenant's policies reaches nothing either: one fixed
  // notice with the link to the Hub, said privately where the channel allows, and no command,
  // no login prompt, no turn (POLICY-AGENT-GATE).
  if (deps.policies) {
    const verdict = await deps.policies.check(name, { slackUserId: env.user });
    if (!verdict.ok) {
      if (deps.policyNotice.shouldSay(name, env.conversation, env.user)) await sayPrivately(verdict.notice);
      console.log(`worker: ${name} — ${env.user} has not acknowledged the tenant's policies; nothing run`);
      return { admitted: false, why: "policy" };
    }
  }

  // A code pasted into the private conversation a login was offered in completes it, and is
  // never a turn (TEAMS-PRIVATE-LOGIN).
  const key = `${name}\u0000${env.conversation}`;
  const waiting = deps.pastedLogins.get(key);
  if (waiting && waiting.until > Date.now() && deps.looksLikeCode(env.text)) {
    deps.pastedLogins.delete(key);
    await deps.submitPastedCode(name, env.conversation, waiting.owner, env.user, env.text).catch(() => false);
    return { admitted: false, why: "pasted_code" };
  }

  // Commands are answered HERE, before the durability boundary: `!status` is a read of
  // state this process already holds, and routing it through a workflow would queue it
  // behind — or interrupt — the very turn it is asking about. They are also answered
  // before the login gate, so `!help` still works on an agent that cannot yet run turns.
  const cmd = deps.parseCommand(env.text);
  if (cmd) {
    const out = await deps.runCommand(name, env.conversation, cmd, env.user).catch((e) => {
      console.error(`worker: ${name} command ${(cmd as { name?: string }).name} failed: ${(e as Error).message}`);
      return `I couldn't run that — ${String((e as Error)?.message ?? e).slice(0, 150)}`;
    });
    // Null means it is not one of ours. An unknown `!word` is far more likely to be
    // ordinary emphasis than a typo'd command, so it falls through to a real turn.
    if (out !== null) {
      // An EMPTY string means the command already said its piece another way - `!connect
      // plaud` posts Block Kit buttons itself. Sending "" on top would post a blank
      // message under them.
      if (out !== "") await say(out);
      return { admitted: false, why: "command" };
    }
  }

  // Whether inference is ready is a different question per mode. A SHARED agent's login is a
  // FACT the registry tracks (auth_state), so ask in the channel rather than spend a turn to
  // discover the same thing. A PER-PERSON agent's is per-speaker — has THIS person signed in
  // their own subscription yet — which only their credential dir can answer, so here (and only
  // here) a file check is the right gate: it is a fact about a person, not a probe standing in
  // for the registry's word about the agent.
  const label = a.cfg.displayName ?? a.cfg.name ?? name;
  if (a.cfg.inference_mode === "per_user") {
    if (!(await deps.hasOwnLogin(a, env.user))) {
      const asked = await deps.askLogin(name, label, env.conversation, env.user, env.user).catch((e) => {
        console.error(`worker: auth prompt failed for ${name}: ${(e as Error).message}`);
        return false;
      });
      if (asked) console.log(`worker: ${name} asked ${env.user} to connect their own ${deps.providerLabelOf(a)} (per_user)`);
      return { admitted: false, why: "login" };
    }
  } else if (a.cfg.auth_state && a.cfg.auth_state !== "ok") {
    const asked = await deps.askLogin(name, label, env.conversation, undefined, env.user).catch((e) => {
      console.error(`worker: auth prompt failed for ${name}: ${(e as Error).message}`);
      return false;
    });
    if (asked) console.log(`worker: ${name} asked for an inference login (auth_state=${a.cfg.auth_state})`);
    return { admitted: false, why: "login" };
  }
  return { admitted: true };
}
