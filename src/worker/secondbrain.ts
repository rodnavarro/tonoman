// The second brain, on disk.
//
// A tenant's second brain is a LIST of git repositories (§8), not one repo, and the agent reaches
// it as files rather than through a search service. That is deliberate: the harness already reads
// and greps files well, the content stays portable and readable whether or not any of this software
// is still running, and there is no index to fall out of date with the repository.
//
// The GRANT is what gates it. An agent with no `tonoman-secondbrain` row in `agent_tool` receives
// no sources from the roster, so revoking the tool in the Hub actually removes the checkout rather
// than hiding a button — which is the difference between a permission and a label.
//
// Credentials are references. A source names a secret; the token is read from the mounted secret
// tree in this pod and used for one clone, never written into the repository's remote URL on disk,
// because `.git/config` would then hold it in plain text for anything that later reads the volume.

import { knownZone } from "../core/timezone";
export { knownZone };
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import * as path from "node:path";

export interface SecondbrainSource {
  id: string;
  label: string;
  repoUrl: string;
  branch?: string;
  subpath?: string;
  authKind?: string;
  secretRef?: string | null;
  readOnly?: boolean;
}

export interface SyncOptions {
  /** Where checkouts live — one directory per source, under the agent's workspace. */
  root: string;
  /** Resolves `<secret>:<key>` from the mounted secret tree. */
  resolveRef(ref: string | null | undefined): Promise<string>;
  log?: (s: string) => void;
}

function run(cmd: string, args: string[], cwd?: string, env?: NodeJS.ProcessEnv): Promise<{ code: number; out: string }> {
  return new Promise((resolve) =>
    execFile(cmd, args, { cwd, env: env ?? process.env, windowsHide: true, maxBuffer: 1 << 24 }, (err, so, se) =>
      resolve({ code: err ? ((err as NodeJS.ErrnoException & { code?: number }).code ?? 1) : 0, out: `${so}${se}` }),
    ),
  );
}

/** A URL carrying the token for exactly one command. Never persisted: the remote on disk stays
 *  credential-free, so the checkout can be read by anything without leaking the token. */
function authedUrl(repoUrl: string, token: string): string {
  if (!token) return repoUrl;
  try {
    const u = new URL(repoUrl);
    // GitHub accepts the token as the username with any password; `x-access-token` is the
    // documented form for an app or PAT.
    u.username = "x-access-token";
    u.password = token;
    return u.toString();
  } catch {
    return repoUrl;
  }
}

/**
 * Clone or refresh every granted source, and return the directories that are ready to read.
 *
 * A source that fails is reported and skipped, never fatal: one unreachable repository must not
 * stop the agent answering from the others, and a silent empty checkout is worse than a log line
 * saying which repo could not be fetched.
 */
export async function sync(sources: SecondbrainSource[], o: SyncOptions): Promise<{ dir: string; label: string }[]> {
  const log = o.log ?? ((s: string) => console.log(s));
  const ready: { dir: string; label: string }[] = [];
  await fs.mkdir(o.root, { recursive: true });

  for (const s of sources) {
    const dir = path.join(o.root, s.id);
    const branch = s.branch || "main";
    const token = await o.resolveRef(s.secretRef);
    const url = authedUrl(s.repoUrl, token);

    const exists = await fs
      .stat(path.join(dir, ".git"))
      .then(() => true)
      .catch(() => false);

    let r: { code: number; out: string };
    if (exists) {
      // Fetch + hard reset rather than pull: the checkout is a cache of the remote, and a merge
      // conflict in a cache is a stuck agent for no benefit.
      await run("git", ["remote", "set-url", "origin", url], dir);
      const was = (await run("git", ["rev-parse", "HEAD"], dir)).out.trim();
      r = await run("git", ["fetch", "--depth", "1", "origin", branch], dir);
      if (r.code === 0) r = await run("git", ["reset", "--hard", `origin/${branch}`], dir);
      // WHAT CAME DOWN TAKES THE PLACE OF WHAT WAS THERE (BRAIN-TODAY-CHECKOUT-STAYS-SMALL). A tip
      // fetched at depth 1 has no ancestor here to be a delta against, so the whole tree arrives
      // again, and the last one is never removed: git tidies on its own at fifty packs, and one
      // checkout of a 1.9 GB tree reached 57 GB in 33 packs first and took production's node out of
      // disk.
      //
      // THIS CHECKOUT HAS A SECOND WRITER. The recap publisher adds, commits and pushes in this same
      // folder (worker.ts builds its brainDir from the same path), under no lock shared with this.
      // Between its `git add` and its `git commit` its objects are referenced by nothing, which is
      // exactly what `--prune=now` takes - so nothing younger than an hour is pruned, and the reflog
      // keeps an hour too. That is git's own answer to a repository other things write to.
      //
      // Tidied when the tip moved, AND whenever packs have piled up anyway: a tidy that failed - out
      // of memory, out of disk - is tried again on the next refresh, not left until the tip moves.
      // One thread and a small window: this runs beside inference on a node short of memory.
      if (r.code === 0) {
        const is = (await run("git", ["rev-parse", "HEAD"], dir)).out.trim();
        const packs = await fs.readdir(path.join(dir, ".git", "objects", "pack")).then((n) => n.filter((f) => f.endsWith(".pack")).length, () => 0);
        if (is !== was || packs > 2) {
          await run("git", ["reflog", "expire", "--expire=1.hour.ago", "--expire-unreachable=1.hour.ago", "--all"], dir);
          const tidied = await run("git", ["-c", "pack.threads=1", "-c", "pack.windowMemory=128m", "-c", "pack.deltaCacheSize=64m", "gc", "--prune=1.hour.ago", "--quiet"], dir);
          // "failed" is the word the worker's quiet timer log lets through.
          if (tidied.code !== 0) log(`secondbrain: ${s.label} refreshed, but tidying its checkout failed (${packs} packs) - it is tried again on the next refresh - ${redact(tidied.out, token).slice(0, 160)}`);
        }
      }
      // Put the credential-free URL back immediately, so it is not sitting in .git/config.
      await run("git", ["remote", "set-url", "origin", s.repoUrl], dir);
    } else {
      r = await run("git", ["clone", "--depth", "1", "--branch", branch, url, dir]);
      if (r.code === 0) await run("git", ["remote", "set-url", "origin", s.repoUrl], dir);
    }

    if (r.code !== 0) {
      // Never print the output raw — it can contain the tokenized URL.
      log(`secondbrain: ${s.label} (${s.repoUrl}) failed to sync — ${redact(r.out, token).slice(0, 200)}`);
      continue;
    }
    const readable = s.subpath ? path.join(dir, s.subpath) : dir;
    ready.push({ dir: readable, label: s.label });
    log(`secondbrain: ${s.label} ready at ${readable}`);
  }
  return ready;
}

/** PURE: strip a token from command output before it reaches a log. Unit-tested, because the one
 *  place a credential leaks is an error message nobody expected to contain one. */
export function redact(text: string, token: string): string {
  let out = text;
  if (token) out = out.split(token).join("***");
  // Belt and braces: any user:pass in a URL, whatever the token was.
  return out.replace(/\/\/[^/@\s]+:[^/@\s]+@/g, "//***:***@");
}

/** The note prepended to a turn so the agent knows what it can read and where. Without it the
 *  files are present but the model has no reason to look. */
/** One of the tenant's outside accounts, as the agent should understand it. */
export interface ConnectionNote {
  kind: string;
  alias: string;
  label?: string | null;
  status?: string | null;
}

/** PURE (the moment is given): the line that tells the agent what time it is, in its zone. Without it the agent takes "today" from the
 *  machine's clock, which is UTC: late in the evening in the Americas it called the next day "today", and that day's figures "yesterday". */
export function nowLine(zone: string | undefined, now: Date = new Date()): string {
  if (!knownZone(zone)) return "";
  const when = new Intl.DateTimeFormat("en-US", { timeZone: zone, weekday: "short", month: "numeric", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }).format(now);
  let name = zone;
  try {
    name = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longGeneric" }).formatToParts(now).find((p) => p.type === "timeZoneName")?.value ?? zone;
  } catch {
    // an older ICU: the zone's own name is enough
  }
  return `It is now ${when} ${name}${name === zone ? "" : ` (${zone})`}. "Today" means that date there; give times in that zone.`;
}

export function contextNote(
  ready: { dir: string; label: string }[],
  timezone = "",
  /** The person's accounts. `null` = the list could not be read at all (v2): the note then says so and never says "none". */
  connections: ConnectionNote[] | null = [],
  name = "",
  /** Brains are on: knowledge comes through the brain tool, so no checkout path is given out. */
  viaBrains = false,
  /** v2 only. `unreadable`: the kinds of account whose list could not be read this turn (named as unknown, never as "none"). `zoneOf: "tenant"`: the zone is the organization's, not a fact about this person. */
  opts: { unreadable?: string[]; zoneOf?: "person" | "tenant"; /** False: a turn with no tool that reaches accounts or brains (promptblocks.ts): only the name and the clock. */ withTools?: boolean; /** The moment of the turn (tests); now when absent. */ now?: Date } = {},
): string {
  // WHO THE AGENT CURRENTLY IS. The name lives in the registry and can be changed from the Hub; the
  // identity/instructions prose is written once and goes stale the moment it is. So the live name is
  // stated here and declared authoritative over the prose — rename an agent and it introduces itself
  // anew on the next roster reload, without anyone editing the instructions to match. Stated first,
  // and present even with no second brain, because "what is your name" must never fall through to
  // whatever a prompt happened to say months ago.
  const naming = name
    ? [
        `Your name is ${name}. This is your current name on the platform and is authoritative: if`,
        `the instructions below call you by a different name, it is out of date — introduce yourself`,
        `and refer to yourself as ${name}.`,
      ].join("\n")
    : "";
  // WHAT TIME IT IS, on every turn, with tools or without: the one fact the agent cannot know from its machine.
  const now = nowLine(timezone, opts.now);
  if (ready.length === 0 && !viaBrains) return [naming, now].filter(Boolean).join("\n\n");
  const noTools = opts.withTools === false;
  const lines = ready.map((r) => `- ${r.label}: ${r.dir}`).join("\n");
  // WHAT TIME IT IS FOR THIS PERSON. A recap page carries a UTC instant and a local rendering, and
  // without being told which is which the agent reads whichever it finds first — asked how many
  // meetings there had been that day, it answered in UTC, four hours out, and sounded certain.
  const clock =
    timezone && timezone !== "UTC"
      ? [
          "",
          ...(now ? [now] : []),
          opts.zoneOf === "tenant" ? `The organization's time zone is ${timezone}. A recap page carries "datetime" (a UTC instant) and` : `This person is in ${timezone}. A recap page carries "datetime" (a UTC instant) and`,
          '"local_time" (the same moment on their clock). The filename stamp is UTC.',
          ...(opts.zoneOf === "tenant"
            ? ["Answer in that zone, and name it whenever a time could be mistaken. If the person says they are elsewhere, use theirs."]
            : ["ALWAYS answer in their local time, and name the zone whenever a time could be mistaken."]),
        ].join("\n")
      : now
        ? ["", now].join("\n")
        : "";
  // WHOSE ACCOUNTS ARE WHOSE.
  //
  // Without this the agent answers from its own tool inventory, which is a different thing wearing
  // the same words. Asked about calendars it said Google Calendar "needs to be authorized via
  // claude.ai connector settings" — true of a connector it could see, and nothing whatever to do
  // with the three Google calendars the TENANT had connected. It could not have known: nothing here
  // told it, so the only calendar-shaped thing in view was the wrong one.
  //
  // Kept even now that the harness runs with `--strict-mcp-config` and those connectors are gone.
  // Belt and braces is not the reason: the agent still needs to be able to say WHICH connection is
  // missing when it cannot do something, and "no calendar is connected" and "I have no calendar
  // tool" are different sentences to the person reading them.
  const unreadable = opts.unreadable ?? [];
  const unreadableLine = unreadable.length
    ? `The accounts of kind ${unreadable.join(", ")} could not be read for this turn. Do not say that none are connected for them; say that you cannot check them now.`
    : "";
  const listed = connections ?? [];
  const accounts =
    connections === null
      ? [
          "",
          "The list of this person's connected accounts could not be read for this turn. Do not say that none are connected;",
          "if something needs an account, say that you cannot check it now.",
        ].join("\n")
      : listed.length
        ? [
            "",
            "This person's connected accounts, as the platform holds them:",
            ...listed.map(
              (c) =>
                `- ${c.kind}/${c.alias}${c.label ? ` (${c.label})` : ""}` +
                `${c.status && c.status !== "connected" ? ` — ${c.status}, not usable yet` : ""}`,
            ),
            ...(unreadable.length
              ? [unreadableLine]
              : [
                  "These are the only accounts that are theirs. If something needs an account that is not",
                  "listed, say so and name the connection required, rather than pointing them at settings",
                  "somewhere else.",
                ]),
          ].join("\n")
        : unreadable.length
          ? ["", unreadableLine].join("\n")
          : [
              "",
              "This person has no outside accounts connected to the platform yet. If something needs one,",
              "say so and name the connection required.",
            ].join("\n");

  if (noTools) return [naming, clock].join("\n").trim();
  if (viaBrains) {
    return [
      naming,
      clock,
      accounts,
      "",
      "If the answer is not in the brains, say so plainly rather than guessing — a wrong",
      "recollection about a real client conversation is worse than no recollection.",
    ]
      .join("\n")
      .trim();
  }
  return [
    naming,
    naming ? "" : undefined,
    "Your second brain is checked out on this machine and is the memory of the business:",
    lines,
    clock,
    accounts,
    "",
    "Search it with Grep and read pages with Read before answering anything about meetings, people,",
    "deals or decisions. If the answer is not in there, say so plainly rather than guessing — a wrong",
    "recollection about a real client conversation is worse than no recollection.",
  ]
    .filter((l) => l !== undefined)
    .join("\n");
}
