// In-channel commands for the Slack worker.
//
// TWO prefixes reach this dispatcher, and both parse and run through the ONE code path here:
//
//   `!command`  — an ordinary message. It works on every connector, carries full `thread_ts`
//                 context because it is a message, and needs no app-manifest change. The universal
//                 fallback, and the only form on connectors that have no slash concept.
//
//   `/command`  — a native Slack slash command. It only reaches the app once REGISTERED in the app
//                 manifest (Tonoman does this automatically from `KNOWN`, see the cloud
//                 `SLACK_SLASH_COMMANDS` + `withCommands`); an unregistered `/word` is intercepted
//                 by Slack and never delivered. It arrives with NO `thread_ts` and wants its reply
//                 on a one-shot `response_url`, so the Slack connector normalizes it to the same
//                 `!`-prefixed line and posts the answer ephemerally (see connector `onSlash`).
//                 Every command in `KNOWN` is therefore both `!status` and `/status`.
//
// The connector erases the `/` transport detail before dispatch (a slash becomes its `!` line), so
// `parse` recognises only `!` and nothing downstream needs to know which prefix the person typed.
//
// The parser is PURE. `run` takes its capabilities as deps so the dispatch is testable without a
// Slack connection, a harness, or Temporal.

import { parseStatusMode, renderStatus, renderWindows, STATUS_MODES, type StatusMode, type UsageWindow } from "../statusline";
import { slotKey } from "./tokenstore";
import type { TurnUsage } from "../core/contracts";

export interface Command {
  name: string;
  /** Everything after the command word, trimmed. */
  arg: string;
}

/** Every command this agent answers. The ONE list — the help text, the unknown-command reply and
 *  the dispatch all read from it, so a command cannot exist in one and not the others. */
export const KNOWN = [
  "help",
  "commands",
  "status",
  "usage",
  "statusline",
  "model",
  "connect",
  "connections",
  "disconnect",
  "logout",
  "code",
  "callback",
  "new",
  "skill",
] as const;

/** What starts a command. One character, on purpose.
 *
 *  `!` is the conventional bot prefix and Slack does nothing special with it.
 *
 *  `.` was briefly accepted too, because `!` is also how Claude Code runs a shell command.
 *  Withdrawn on the reasoning that settles it: that interception happens INSIDE Claude Code, before
 *  anything is ever sent — so a second prefix here cannot help with a keystroke this code never
 *  sees. It was surface for a collision that cannot occur.
 *
 *  `/` is NOT a prefix here, but for a subtler reason now: Slack owns that namespace and only
 *  delivers a slash command once it is REGISTERED in the app manifest (Tonoman registers every
 *  `KNOWN` command automatically). A registered `/status` DOES reach the app — but as a
 *  `slash_commands` frame, not a message, so the Slack connector normalizes it to the `!`-prefixed
 *  line before it ever reaches `parse`. `parse` therefore still needs to recognise only `!`: it is
 *  the one internal form, and `/` is a Slack transport detail the connector has already erased. */
const PREFIX = /^!/;

/** Turn a marketing model name into the exact name the Claude CLI understands.
 *
 *  Three shapes, and only these are rewritten:
 *
 *   - a BARE family — `opus`, `sonnet`, `haiku` — is the CLI's own alias, the LATEST of that family.
 *     It is kept as-is, because that is the future-proof value: when a new generation ships, `opus`
 *     follows it and a pinned id does not (see the roster's stored default).
 *
 *   - a family WITH a version — `opus-5`, "Opus 5", `opus5`, `opus 4.8` — names a SPECIFIC model,
 *     which the CLI spells `claude-<family>-<version>` (`claude-opus-5`, `claude-opus-4-8`). This is
 *     the case that used to strand a conversation: the CLI knows `opus` and `claude-opus-5`, never
 *     `opus-5`, so the reasonable read of the Hub's "Claude Opus 5" label failed cryptically on the
 *     next turn. It now becomes the specific id, and — the point of doing this precisely — `opus-4-8`
 *     becomes `claude-opus-4-8` rather than silently collapsing to the latest opus.
 *
 *  Everything else — a full `claude-…` id a person pasted, a Bedrock profile, an unknown string —
 *  passes through UNTOUCHED. The harness owns the real list, so an id it does not know still surfaces
 *  its own error rather than a guess at it, and a deliberate pin is never mangled. */
export function canonicalModel(raw: string): string {
  const s = raw.trim();
  const low = s.toLowerCase();
  if (/^(opus|sonnet|haiku)$/.test(low)) return low; // the CLI alias — the latest of that family
  const m = low.match(/^(opus|sonnet|haiku)[\s._-]*(\d[\d._-]*\d|\d)$/);
  if (m) {
    const version = m[2].replace(/[._]/g, '-').replace(/-+/g, '-');
    return `claude-${m[1]}-${version}`; // a specific model: claude-opus-5, claude-opus-4-8
  }
  return s;
}

/** PURE: strip the FORMATTING off a line so the command inside it can be seen.
 *
 *  Slack delivers markdown source, not rendered text, so a message typed as code arrives as
 *  "`!connect claude`" — backticks and all — and no command matches it.
 *
 *  That is not an exotic way to type it. It is what happens when somebody copies the instruction we
 *  gave them: notLoggedInNotice() says Send `!connect claude`, and pasting that back is the most
 *  obedient thing a person can do. We wrote the trap and then failed to open it.
 *
 *  Only a whole wrap comes off, never a stray backtick inside an argument, and at most a few layers
 *  — a copied line can arrive wrapped in both code and bold. */
export function undecorate(text: string): string {
  let t = (text ?? "").trim();
  for (let i = 0; i < 3; i++) {
    const before = t;
    t = t
      .replace(/^```+\s*([\s\S]*?)\s*```+$/, "$1")
      .replace(/^`([^`]*)`$/, "$1")
      .replace(/^([*_~])([\s\S]*)\1$/, "$2")
      .trim();
    if (t === before) break;
  }
  return t;
}

/** Recognise a command. Returns undefined for ordinary text, which is the common case — so this
 *  runs on every inbound message and must not be clever about it. */
export function parse(text: string): Command | undefined {
  const t = undecorate(text);
  if (!PREFIX.test(t) || !/^![a-z]/i.test(t)) return undefined;
  const m = /^!(\S+)\s*([\s\S]*)$/.exec(t);
  if (!m) return undefined;
  const name = m[1]!.toLowerCase();
  // Skills are called skills now; `!skill` runs the same command, and `!skill` keeps working.
  // Connections are called credentials now (CRED-ABSORBS-CONNECTION); `!connections` keeps working.
  const ALIASES: Record<string, string> = { skill: "skill", credentials: "connections" };
  return { name: ALIASES[name] ?? name, arg: (m[2] ?? "").trim() };
}

/** PURE: a slash command's line with the app's name taken off — `!sapien-dev-connect plaud` →
 *  `!connect plaud`.
 *
 *  Slack apps register Tonoman's commands as `/<app-name>-<command>`, because Slack resolves a
 *  command per workspace and two apps' `/connect` collide. The connector turns the slash into
 *  `!sapien-dev-connect`; this finds the known command it ends with, the LONGEST match so a command
 *  that ends with another's name (`connections` / `connect`) resolves to itself. The prefix is not
 *  checked against the agent's name: it only has to route, and Slack only delivers this app's own
 *  commands to this app. A bare `!connect` (an unprefixed app) passes through unchanged. */
export function unprefixSlash(line: string, known: readonly string[] = KNOWN): string {
  const m = /^!(\S+)([\s\S]*)$/.exec(line.trim());
  if (!m) return line;
  const word = m[1]!.toLowerCase();
  if (known.includes(word)) return line;
  const base = [...known].sort((a, b) => b.length - a.length).find((k) => word.endsWith(`-${k}`));
  return base ? `!${base}${m[2]}` : line;
}

/** PURE: the closest command to something somebody typed, or undefined.
 *
 *  Prefix matching in both directions rather than an edit distance: `!connections` should suggest
 *  `!connect`, and `!conn` should too. That is the actual shape of the mistake — people guess at a
 *  longer or shorter form of a command they half-remember, not at an anagram of one. */
export function nearest(name: string, known: readonly string[] = KNOWN): string | undefined {
  const n = name.toLowerCase();
  const hit = known.find((k) => k === n) ?? known.find((k) => n.startsWith(k) || k.startsWith(n));
  return hit;
}

/** One outside account, as a person needs to see it: what it is, what they called it, and whether
 *  it is actually working. */
export interface ConnectionLine {
  kind: string;
  alias: string;
  label?: string;
  status?: string;
  externalAccount?: string;
}

export interface CommandDeps {
  /** The connectors THIS agent may connect (connectkinds.ts): `!connect`, `!disconnect`, `!help` and `!connections` offer only these, and refuse
   *  the rest without listing them. Absent: every connector, as before. */
  connectKinds?(agent: string): readonly string[];
  /** What this agent is connected to. Absent on a deployment with no registry behind it. */
  connections?(agent: string): Promise<ConnectionLine[]>;
  /** Run a Skill on ONE item now, out of band from its schedule — the on-demand, tool-like trigger.
   *  Shares the poll's per-item workflow id, so an on-demand run and a scheduled one never
   *  double-process the same item. Absent on a deployment with no Skill runtime behind it. */
  runSkill?(
    agent: string,
    skill: string,
    item: string,
    user?: string,
    force?: boolean,
    /** WHAT started this run, and who asked. `!skill` is a `command`; the Hub's run-now button is
     *  `hub` and supplies its own `requestedBy`. Recorded on the run, never interpreted here. */
    o?: { trigger?: "schedule" | "command" | "hub"; requestedBy?: string },
  ): Promise<{ started: boolean; message: string; workflowId?: string }>;
  /** Start a three-legged login and return the URL to put in front of the person, or a problem to
   *  show them. The registry owns the flow — it holds the client secret and the pending state; the
   *  worker only carries the answer into the channel. */
  beginOauth?(
    agent: string,
    provider: string,
    alias: string,
    conversation: string,
  ): Promise<{ url?: string; problem?: string }>;
  /** THIS agent's status-footer mode in the conversation (CONVO-EACH-AGENT-ITS-OWN). */
  getMode(agent: string, conversation: string): StatusMode;
  setMode(agent: string, conversation: string, mode: StatusMode): void;
  /** THIS agent's last turn's usage in this conversation, if it has run one. */
  lastUsage(agent: string, conversation: string): TurnUsage | undefined;
  /** Account headroom (5h / 7d). Fetched from the agent's own runtime; [] when unavailable. */
  /** The 5h/7d allowance — the SPEAKER's own login on an agent that runs inference per person. */
  windows(agent: string, user?: string): Promise<UsageWindow[]>;
  /** Which inference account THIS agent runs on. Empty when the deployment cannot say.
   *
   *  Worth a line in `!status` because it is otherwise unknowable from the outside: two agents
   *  answering identically may be spending two different people's subscriptions, or the same one
   *  twice, and nothing in a reply distinguishes those. */
  claudeAccount?(agent: string, user?: string): Promise<string>;
  /** WHICH provider this agent answers on, named for a person ("Claude" / "Codex"). The account
   *  line above says WHOSE; without this it does not say whose WHAT — and an agent quietly moved to
   *  the other provider reads identically to one that was not. */
  inferenceProvider?(agent: string): string;
  /** Which model THIS conversation runs. Scoped to the conversation, never to the process: one
   *  worker serves every thread in the tenant, so a process-wide knob meant one person's `!model`
   *  changed the model under everybody else mid-conversation. */
  getModel(agent: string, conversation: string): string | undefined;
  setModel(agent: string, conversation: string, model: string | undefined): void;
  /** Forget this conversation's history and start it over. Optional: a deployment that keeps no
   *  session has nothing to forget, and `!new` says so instead of claiming a reset. */
  resetSession?(agent: string, conversation: string): void;
  /** Connect this agent's Plaud account. Returns the text to post — a login link the person
   *  opens themselves, because the account being connected is theirs and not ours. `user` connects
   *  the SPEAKER's own account on a per-person agent; ignored on a shared one. */
  /** Set on a v2 worker: a login is made in the Hub, so these commands say `HUB_CONNECT_TEXT` and keep nothing. The sign-in of the agent's own model (claude, codex) is not one. */
  connectInHub?: string;
  connectPlaud?(agent: string, conversation: string, user?: string): Promise<string>;
  /** Forget this agent's Plaud account and revoke it upstream — the speaker's own on a per-person
   *  agent, so one teammate signing out never touches another's. */
  disconnectPlaud?(agent: string, user?: string): Promise<string>;
  /** Sign this agent out of its Claude subscription — the speaker's own when `user` is set and the
   *  agent runs inference per person. */
  disconnectClaude?(agent: string, user?: string): Promise<string>;
  /** Offer a fresh Claude login in this conversation. Returns "" when the offer IS the message: it
   *  is posted as blocks, and returning text as well would post the whole thing twice. `user` signs
   *  in the speaker's own subscription for a per-person agent. */
  connectClaude?(agent: string, conversation: string, user?: string): Promise<string>;
  /** Offer the calendar dialog. Same contract: "" when the blocks are the message. */
  connectIcs?(agent: string, conversation: string): Promise<string>;
  /** Offer the private dialog for a person's own LOREALISTAR login (drop-watch.md) — for a copy of
   *  the tool when `copy` names one (`lorealistar-2`, D-TOOL-COPIES in Tonoman Cloud). */
  connectLorealistar?(agent: string, conversation: string, copy?: string): Promise<string>;
  /** The kind a word names when it is one of this agent's copies of a tool that takes a person's
   *  login — `plaud-2` → plaud — so `!connect plaud-2` connects that copy (D-TOOL-COPIES). */
  toolCopyKind?(agent: string, word: string): string | undefined;
  /** Forget the SPEAKER's LOREALISTAR login, and stop watching for them. */
  disconnectLorealistar?(agent: string, user?: string): Promise<string>;
  /** Finish a connection with the callback URL the person pasted back. `user` completes the
   *  speaker's own login on a per-person agent (the pending PKCE verifier is under their scope). */
  finishPlaud?(agent: string, pasted: string, user?: string): Promise<string>;
  /** Whether this agent already has a Plaud account connected — the speaker's own on a per-person
   *  agent, so "already connected" answers for the right person. */
  plaudConnected?(agent: string, user?: string): Promise<boolean>;
}

/** PURE: the command list, with the connector lines of THIS agent's connectors only (all of them when the deployment gives no list). */
export function helpFor(kinds: readonly string[] = CONNECT_KINDS): string {
  const has = (k: string) => kinds.includes(k);
  const signIn = INFERENCE_KINDS.filter(has);
  const forget = ["plaud", "lorealistar"].filter(has);
  return [
    "*Commands* — type these as an ordinary message.",
    "• `!status` — token use for the last turn and how much of your Claude plan is left",
    `• \`!statusline ${STATUS_MODES.join("|")}\` — whether that shows under every answer`,
    "• `!model` — which model this conversation runs; `!model <name>` to change it here only",
    ...(has("plaud") ? ["• `!connect plaud` — connect your Plaud account, so I can pick up your recordings"] : []),
    ...(has("google") || has("outlook") ? ["• `!connect google` / `!connect outlook` — add a calendar, so I know which meeting a recording was"] : []),
    ...(has("ics") ? ["• `!connect ics` — add a calendar by its published address, when the account itself is blocked"] : []),
    ...(has("google") || has("outlook") ? ["•  …add a name to keep more than one: `!connect google work`"] : []),
    ...(signIn.length ? [`• ${signIn.map((k) => `\`!connect ${k}\``).join(" / ")} — sign in to the subscription I answer on`] : []),
    ...(has("lorealistar") ? ["• `!connect lorealistar` — connect your own LOREALISTAR login, so I can watch for new drops for you"] : []),
    ...(forget.length ? [`• ${forget.map((k) => `\`!disconnect ${k}\``).join(" / ")} — forget it again`] : []),
    ...(signIn.length ? [`• ${signIn.map((k) => `\`!disconnect ${k}\``).join(" / ")} — sign out of the subscription I answer on`] : []),
    "• `!credentials` — the logins this agent uses (`!connections` also works)",
    "• `!skill <name> <id> [again]` — run a skill on one item now, instead of waiting for its schedule (`again` re-runs an already-filed item)",
    "• `!skill agenda-brief now` — review today's calendar now: what's left, what overlaps, where the free time is",
    "• `!new` — forget this thread and start over",
    "• `!help` — this",
  ].join("\n");
}

/** `!new`, when there IS something to clear.
 *
 *  This text used to say the opposite — "I keep no memory across them" — and it was true then,
 *  because a thread had no memory to keep. Now that a thread continues one harness session, `!new`
 *  drops it and the next message starts over. A command that describes the behaviour it had
 *  BEFORE the feature landed is worse than no command at all. */
const NEW_DONE = [
  "🧹 Forgotten. This thread starts over from your next message.",
  "_Nothing is deleted — I just stop reading back past here._",
].join("\n");

/** `!new` where the deployment keeps no session at all: say so rather than claim a reset. */
const NEW_NOOP = [
  "Every thread is its own conversation — I keep no memory across them.",
  "Start a fresh one with the ✏️ *New chat* button at the top of this pane, or by replying in a new thread.",
  "That is what `/new` did on Telegram and Teams; in Slack the thread already is it.",
].join("\n");

/** PURE: one list of what an agent is connected to, from stores that do not know about each other.
 *
 *  THE BUG THIS EXISTS FOR. `!connect plaud` answered "your Plaud account is already connected" and
 *  `!connections`, one line later, answered "nothing is connected yet". Neither was wrong: the
 *  first asks the token store, the second listed `connection` rows, and Plaud predates the
 *  connection model so it has never had a row. A person cannot be expected to know which question
 *  they asked.
 *
 *  THE REGISTRY WINS on any kind it holds. It is the store the connection model is migrating
 *  towards, so once a kind has a row there, that row is the truth and the legacy check is noise.
 *  This is what makes the merge a bridge rather than a permanent second source: when Plaud moves,
 *  its entry here stops being reachable and nothing else changes. */
export function mergeConnections(registry: readonly ConnectionLine[], legacy: readonly ConnectionLine[]): ConnectionLine[] {
  const kinds = new Set(registry.map((c) => c.kind));
  return [...registry, ...legacy.filter((c) => !kinds.has(c.kind))];
}

/** The credentials that live OUTSIDE the registry, asked of the connectors that own them.
 *
 *  Failures are swallowed deliberately: a token store that cannot be read should not turn
 *  `!connections` into an error page. An absent line reads as "not connected", which is the safer
 *  of the two wrong answers here — the other one hides the calendars that ARE connected. */
async function gatherLegacy(deps: CommandDeps, agent: string, user?: string): Promise<ConnectionLine[]> {
  const out: ConnectionLine[] = [];

  if (await deps.plaudConnected?.(agent, user).catch(() => false)) {
    out.push({ kind: "plaud", alias: "default", label: "Plaud account", status: "connected" });
  }

  // The Claude subscription belongs here too, and its absence was the other half of the confusion:
  // an agent is plainly "connected to" the thing it answers on, and `!connections` never said so.
  // On a per-person agent this is the SPEAKER's own subscription.
  const account = await deps.claudeAccount?.(agent, user).catch(() => "");
  if (account && !/^not signed in/i.test(account)) {
    const provider = deps.inferenceProvider?.(agent) ?? "Claude";
    out.push({
      kind: provider.toLowerCase(),
      alias: "default",
      label: `${provider} subscription`,
      status: "connected",
      externalAccount: account,
    });
  }

  return out;
}

/** The connector a connection command names, and whatever follows it. A pasted callback address
 *  is one long token, so the split is on the FIRST word only. */
export function splitConnector(arg: string): { which: string; rest: string } {
  const t = (arg ?? "").trim();
  if (!t) return { which: "", rest: "" };
  const i = t.search(/\s/);
  if (i < 0) return { which: t.toLowerCase(), rest: "" };
  return { which: t.slice(0, i).toLowerCase(), rest: t.slice(i + 1).trim() };
}

/** What `!connect` ACTUALLY dispatches. Declared once, because the version of this that lived only
 *  inside a sentence disagreed with the code: `!connect claude` was refused with
 *  `I don't have a "claude" connector. Today: plaud, google, outlook or claude.` - a message that
 *  contradicts itself in one line, reached by following the instruction the agent had just given.
 *  The dispatch below is checked against this list, so the two cannot drift apart again without a
 *  test failing. */
export const CONNECT_KINDS = ["claude", "codex", "plaud", "google", "outlook", "ics", "lorealistar"] as const;

/** The inference providers, as a person names them. Both reach the SAME gate — which one an agent
 *  actually runs on is the roster's business, not the typist's, so `!connect codex` on a Claude
 *  agent starts a Claude login rather than refusing over a word. */
export const INFERENCE_KINDS = ["claude", "codex"] as const;

/** What a v2 worker says to `!connect <login>`, `!code` and `!disconnect <login>`: a connection of Tonoman Cloud is made in the Hub, where Cloud keeps it. One text, so the chat never saves a login where Cloud cannot read it. */
export const HUB_CONNECT_TEXT = "Connections are made in the Hub: open the agent there and use Connections to connect or disconnect an account. Nothing was saved from this chat.";

/** The refusal names what is available HERE - `!code` takes only plaud, `!disconnect` takes two -
 *  rather than reciting one global list in a context where most of it is wrong. */
/** A connector this agent does not use, refused in words. The others are not listed: they are this agent's business only when it uses them. */
function notUsed(which: string): string {
  return `This agent does not use ${which.replace(/[^a-z0-9._-]/g, "").slice(0, 40) || "that"}.`;
}

function unknownConnector(which: string, allowed: readonly string[]): string {
  const q = allowed.map((c) => `\`${c}\``);
  const list = q.length > 1 ? `${q.slice(0, -1).join(", ")} or ${q[q.length - 1]}` : (q[0] ?? "none");
  return `I don't have a "${which}" connector here. I can do: ${list}.`;
}

/** Runs a command. Returns the text to post, or null when the input was not a command we own —
 *  in which case the caller must treat it as an ordinary message. */
export async function run(
  deps: CommandDeps,
  agent: string,
  conversation: string,
  cmd: Command,
  /** WHO typed it — threaded to the Claude connect/disconnect/status commands so a per-person
   *  agent signs in (and reports) the speaker's own subscription. Ignored by a shared agent. */
  user?: string,
  now: number = Date.now(),
): Promise<string | null> {
  // The connectors this agent may connect (connectkinds.ts); every one when the deployment does not say.
  const kinds: readonly string[] = deps.connectKinds?.(agent) ?? CONNECT_KINDS;
  /** Whether a word names a connector this agent uses, or a copy of one (`plaud-2`). */
  const usesKind = (which: string): boolean => kinds.includes(which) || kinds.includes(deps.toolCopyKind?.(agent, which) ?? "");
  switch (cmd.name) {
    case "help":
    case "commands":
      return helpFor(kinds);

    // Both connection commands name the connector: `!connect plaud`, `!code plaud <address>`.
    //
    // Plaud is the only one today, so the word is redundant right now and deliberately required
    // anyway. Calendars are already on the list, and the moment a second connector exists a bare
    // `!connect` becomes ambiguous — at which point every instruction written down, and every
    // person who learned the short form, is wrong. Cheaper to be explicit while there is one.
    case "code":
    case "callback": {
      if (deps.connectInHub) return deps.connectInHub;
      if (!deps.finishPlaud) return "There is no connection waiting for a code here.";
      const { which, rest } = splitConnector(cmd.arg);
      if (which && which !== "plaud") return unknownConnector(which, ["plaud"]);
      if (!rest) return "Paste the whole address from your browser after `!code plaud`, including the part after the `?`.";
      return deps.finishPlaud(agent, rest, user);
    }

    case "disconnect":
    case "logout": {
      const { which } = splitConnector(cmd.arg);
      const forget = ["plaud", "lorealistar", ...INFERENCE_KINDS].filter((k) => kinds.includes(k));
      if (!which) {
        if (!deps.connectKinds) return "Which one? `!disconnect plaud` or `!disconnect claude`.";
        return forget.length ? `Which one? ${forget.map((k) => `\`!disconnect ${k}\``).join(", ")}.` : "There is nothing to disconnect for this agent.";
      }
      if (deps.connectKinds && !usesKind(which)) return notUsed(which);
      if (deps.connectInHub && !(INFERENCE_KINDS as readonly string[]).includes(which)) return deps.connectInHub;
      // A copy of a tool forgets the person's login for that copy only (D-TOOL-COPIES).
      const copyKind = deps.toolCopyKind?.(agent, which);
      if (copyKind && user) {
        const key = slotKey(which, user);
        if (copyKind === "plaud" && deps.disconnectPlaud) return deps.disconnectPlaud(agent, key);
        if (copyKind === "lorealistar" && deps.disconnectLorealistar) return deps.disconnectLorealistar(agent, key);
      }
      if ((INFERENCE_KINDS as readonly string[]).includes(which)) {
        if (!deps.disconnectClaude) return "I have no way to sign out of an inference provider on this deployment.";
        return deps.disconnectClaude(agent, user);
      }
      if (which === "lorealistar") {
        if (!deps.disconnectLorealistar) return "I can't watch LOREALISTAR on this deployment.";
        return deps.disconnectLorealistar(agent, user);
      }
      if (which !== "plaud") return unknownConnector(which, ["plaud", "lorealistar", ...INFERENCE_KINDS]);
      if (!deps.disconnectPlaud) return "I have no way to disconnect an account on this deployment.";
      return deps.disconnectPlaud(agent, user);
    }

    case "connect": {
      const { which, rest } = splitConnector(cmd.arg);
      if (!which) return kinds.length ? `Which one? ${kinds.map((c) => `\`!connect ${c}\``).join(", ")}.` : "There is nothing to connect for this agent.";
      // Only this agent's connectors: another is refused in words, and the rest are not listed.
      if (deps.connectKinds && !usesKind(which)) return notUsed(which);
      // A v2 worker keeps no login: every one except the agent's own model's is made in the Hub (a name that is no connector is still said to be none, below).
      if (deps.connectInHub && !(INFERENCE_KINDS as readonly string[]).includes(which) && ((CONNECT_KINDS as readonly string[]).includes(which) || deps.toolCopyKind?.(agent, which))) return deps.connectInHub;
      // A copy of a tool (`plaud-2`, D-TOOL-COPIES in Tonoman Cloud): the person's own login for that
      // copy, kept apart from the one they connected for the first — the same account, or another.
      const copyKind = deps.toolCopyKind?.(agent, which);
      if (copyKind === "plaud" || copyKind === "lorealistar") {
        if (!user) return "I don't know who is asking, so I can't keep a login for you.";
        if (copyKind === "lorealistar") {
          if (!deps.connectLorealistar) return "I can't watch LOREALISTAR on this deployment.";
          return deps.connectLorealistar(agent, conversation, which);
        }
        if (!deps.connectPlaud) return "I have no way to connect an account on this deployment.";
        const key = slotKey(which, user);
        if (rest.toLowerCase() !== "again" && (await deps.plaudConnected?.(agent, key).catch(() => false))) {
          return `✅ Your Plaud login for ${which} is already connected. Type \`!connect ${which} again\` to sign in with a different one.`;
        }
        return deps.connectPlaud(agent, conversation, key);
      }
      if (!(CONNECT_KINDS as readonly string[]).includes(which)) return unknownConnector(which, CONNECT_KINDS);

      // The subscription this agent ANSWERS on, as opposed to an outside account it reads. Listed
      // with the others because that is not a distinction a person has any reason to know - and
      // `!disconnect claude` has always existed, so the missing half read as a broken command.
      if ((INFERENCE_KINDS as readonly string[]).includes(which)) {
        if (!deps.connectClaude) return "I have no way to sign in to an inference provider on this deployment.";
        return deps.connectClaude(agent, conversation, user);
      }

      // A published calendar address, which has no login at all - only a URL. Collected in a dialog
      // rather than typed here because the URL IS the credential: anyone holding it reads the
      // calendar forever, and a pasted link stays in channel history and in workspace exports.
      if (which === "ics") {
        if (!deps.connectIcs) return "I can't add a calendar on this deployment.";
        return deps.connectIcs(agent, conversation);
      }

      // An email and a PASSWORD: a private dialog, never a typed command (DROPS-OWN-LOGIN).
      if (which === "lorealistar") {
        if (!deps.connectLorealistar) return "I can't watch LOREALISTAR on this deployment.";
        return deps.connectLorealistar(agent, conversation);
      }

      // The calendar providers. Three-legged, and they land on our OWN callback rather than on a
      // dead page somebody has to copy out of a browser bar — those apps are ours, so we chose the
      // redirect. Nothing comes back through the channel at all.
      if (which === "google" || which === "outlook") {
        if (!deps.beginOauth) return "I can't connect that on this deployment.";
        // Everything after the connector name is what they want to CALL it — "work", "personal".
        // A tenant can have several of each, and this is how a person tells them apart afterwards.
        const alias =
          (rest || "default").toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) ||
          "default";
        const r = await deps.beginOauth(agent, which, alias, conversation);
        if (!r.url) return `⚠️ I couldn't start that — ${r.problem ?? "no reason given"}.`;
        const what = which === "google" ? "Google Calendar" : "Outlook Calendar";
        return (
          `*Connect ${what}* — <${r.url}|open this and approve>.\n` +
          "You'll land on a page that says it worked. Nothing to copy back.\n" +
          `I'll file it as *${alias}*` +
          (alias === "default" ? " — put a name after the command if you want more than one." : ".")
        );
      }

      if (!deps.connectPlaud) return "I have no way to connect an account on this deployment.";
      if (rest.toLowerCase() !== "again" && (await deps.plaudConnected?.(agent, user).catch(() => false))) {
        // Reconnecting revokes nothing but does replace the tokens, so it is worth one sentence
        // rather than silently doing it to somebody who typed the wrong thing.
        return "✅ Your Plaud account is already connected. Type `!connect plaud again` to sign in with a different one.";
      }
      return deps.connectPlaud(agent, conversation, user);
    }

    case "new":
      if (!deps.resetSession) return NEW_NOOP;
      // Only the caller's own history of this thread (D-THREAD-HISTORY) — the key is theirs.
      deps.resetSession(agent, `${conversation}#${(user ?? "").replace(/[^A-Za-z0-9_-]/g, "") || "platform"}`);
      return NEW_DONE;

    case "status":
    case "usage": {
      const windows = await deps.windows(agent, user).catch(() => [] as UsageWindow[]);
      const account = (await deps.claudeAccount?.(agent, user).catch(() => "")) ?? "";
      const provider = deps.inferenceProvider?.(agent) ?? "Claude";
      const who = account ? `🔑 ${provider} account: ${account}` : `🔑 Inference provider: ${provider}`;
      const u = deps.lastUsage(agent, conversation);
      // Account headroom is always answerable; per-turn numbers only after a turn has run here.
      const body =
        u === undefined
          ? `${renderWindows(windows, now)}\n\n_No turn has run in this thread yet, so there is nothing per-turn to report._`
          : (renderStatus("full", u, deps.getModel(agent, conversation), windows, now) ?? renderWindows(windows, now));
      return who ? `${who}\n\n${body}` : body;
    }

    case "statusline": {
      if (!cmd.arg) {
        return `📊 Status line is *${deps.getMode(agent, conversation)}*. Set it with \`!statusline ${STATUS_MODES.join("|")}\`.`;
      }
      const mode = parseStatusMode(cmd.arg);
      if (!mode) return `I don't know the mode "${cmd.arg}". Use \`!statusline ${STATUS_MODES.join("|")}\`.`;
      deps.setMode(agent, conversation, mode);
      return `📊 Status line is now *${mode}*.`;
    }

    case "model": {
      const current = deps.getModel(agent, conversation);
      if (!cmd.arg) {
        return current
          ? `🧠 This conversation is running *${current}*.`
          : "🧠 This conversation is on the default model.";
      }
      if (cmd.arg.toLowerCase() === "default") {
        deps.setModel(agent, conversation, undefined);
        return "🧠 Back to the default model from the next message.";
      }
      // Marketing name → CLI alias, so `!model opus-5` (a reasonable read of the Hub's "Claude Opus
      // 5") means `opus` rather than a model that does not exist. A full `claude-…` id or an unknown
      // name still passes through and surfaces the harness's own error — the harness owns the real
      // list; this only rescues the family names a person actually types. Scoped to THIS conversation.
      const model = canonicalModel(cmd.arg);
      deps.setModel(agent, conversation, model);
      const note = model !== cmd.arg.trim() ? ` (\`${cmd.arg.trim()}\` → \`${model}\`)` : "";
      return `🧠 Model set to *${model}* for this conversation${note} — from the next message.`;
    }

    case "connections": {
      if (!deps.connections) return "I can't see connections on this deployment.";
      // The registry is only ONE of the places a credential lives, and answering from it alone is
      // how `!connect plaud` came to say "already connected" one line above `!connections` saying
      // "nothing is connected yet". Both were right about their own store. See mergeConnections.
      const list = mergeConnections(await deps.connections(agent), await gatherLegacy(deps, agent, user));
      if (list.length === 0) {
        // Not an error, and worth saying in words. An empty list and a broken lookup look identical
        // if the answer is a blank line.
        return kinds.length ? `Nothing is connected yet. Try ${kinds.map((c) => `\`!connect ${c}\``).join(", ")}.` : "Nothing is connected yet.";
      }
      const lines = list.map((c) => {
        // The NAME first, because that is what a person gave it and what they will use to refer to
        // it. The kind is a detail; `Globex Outlook ICS` means something, `ics` does not.
        const name = c.label || c.alias;
        const who = c.externalAccount ? ` — ${c.externalAccount}` : "";
        // Only when it is NOT connected. A green tick on every line trains people to stop reading;
        // a line that says something only when something is wrong keeps its meaning.
        const bad = c.status && c.status !== "connected" ? `  ⚠️ ${c.status}` : "";
        return `• *${name}* (\`${c.kind}/${c.alias}\`)${who}${bad}`;
      });
      return [`*Connected* — ${list.length} thing${list.length === 1 ? "" : "s"}:`, ...lines].join("\n");
    }

    // On-demand, like a tool: `!skill meeting-recap <recording-id>` runs the Skill on that one
    // item now. The same Skill a schedule polls, invoked by hand — a Skill is triggered by
    // schedule, on demand, or both.
    case "skill": {
      if (!deps.runSkill) return "This deployment can't run a skill on demand.";
      const parts = (cmd.arg ?? "").trim().split(/\s+/).filter(Boolean);
      // A trailing `again` (or `force`) re-runs an item already filed — bypassing the idempotency
      // guard that otherwise makes "run this again" a no-op. It is the last word, so it never
      // collides with a recording id (ids carry no spaces).
      const force = /^(again|force|--force)$/i.test(parts[parts.length - 1] ?? "");
      const tokens = force ? parts.slice(0, -1) : parts;
      const [name, ...rest] = tokens;
      const item = rest.join(" ");
      if (!name || !item)
        return "Usage: `!skill <name> <recording-id> [again]` — runs a skill on one item now; `again` re-runs an already-filed item.";
      const r = await deps.runSkill(agent, name, item, user, force);
      return r.message;
    }

    default: {
      // NEVER fall through to a turn.
      //
      // It used to return null here, which handed `!connections` to the harness as ordinary text —
      // and the harness, being Claude Code, answered confidently about ITS OWN connectors: Google
      // Drive, Gmail, MCP. A plausible answer to a question nobody asked, about a different system
      // entirely. Silence would have been better; this is better than silence.
      //
      // The prefix is deliberate and learned, so anything wearing it is a command attempt. Saying
      // so costs one message; guessing wrong costs somebody their afternoon.
      const guess = nearest(cmd.name);
      return (
        `I don't know \`!${cmd.name}\`.` +
        (guess ? ` Did you mean \`!${guess}\`?` : "") +
        `\n\n${helpFor(kinds)}`
      );
    }
  }
}
