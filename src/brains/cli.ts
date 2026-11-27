// `tonoman` — the one command every agent has in every turn (Tonoman Cloud docs/definition/objects/
// cli.md, D-CAPABILITIES-AS-CLI). It replaces the MCP brain tool: an MCP tool puts its whole schema in
// every model call, a command costs one paragraph and is learned with `--help`.
//
// The script is written to the broker's scratch folder at start (like the MCP shim was) and run by
// the turn's shell. Who it acts for is the turn's token in its environment, checked by the broker on
// every call (CLI-ACTS-AS-SPEAKER); a token whose turn has ended is refused (CLI-DIES-WITH-TURN).

/** What the agent's context says about `tonoman`: one paragraph, however many commands there are
 *  (CLI-SMALL-CONTEXT). */
export const CLI_NOTE = [
  "You have one command-line tool, `tonoman`, and no other program. It reaches the ContextBrains this person",
  "can read and write (and, where they are on, Receipts and the tools your organization gives you). Run `tonoman --help` to see its groups and",
  "`tonoman <group> --help` for each command's arguments. Start with `tonoman brain list`.",
].join("\n");

/** `tonoman` as ONE MCP tool, for a harness that must not have a shell (Codex): the tool takes the
 *  command's arguments and runs the very same CLI. One short schema, however many commands. */
export const toolShimSource = String.raw`"use strict";
const { execFile } = require("node:child_process");
const tool = {
  name: "tonoman",
  description: "Tonoman's one command. Pass its arguments as a list, e.g. [\"brain\",\"list\"]. Start with [\"--help\"]; [\"<group>\",\"--help\"] lists a group's commands and arguments.",
  inputSchema: { type: "object", properties: { args: { type: "array", items: { type: "string" } } }, required: ["args"] },
};
const send = (m) => process.stdout.write(JSON.stringify(m) + "\n");
// A call still running when the harness closes our input is answered before we exit.
let pending = 0, ended = false;
const done = () => { if (ended && pending === 0) process.exit(0); };
const run = (args) => new Promise((resolve) => {
  pending++;
  execFile(process.execPath, [process.env.TONOMAN_CLI_PATH, ...(Array.isArray(args) ? args.map(String) : [])], { env: process.env, timeout: 120000, maxBuffer: 1 << 22 }, (err, so, se) =>
    resolve({ content: [{ type: "text", text: (String(so) + String(se)).trim() || "(no output)" }], isError: !!err }));
});
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", async (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line) continue;
    let m; try { m = JSON.parse(line); } catch { continue; }
    if (m.id === undefined) continue;
    if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: (m.params && m.params.protocolVersion) || "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "tonoman", version: "1" } } });
    else if (m.method === "tools/list") send({ jsonrpc: "2.0", id: m.id, result: { tools: [tool] } });
    else if (m.method === "tools/call") {
      const result = m.params && m.params.name === "tonoman" ? await run(m.params.arguments && m.params.arguments.args) : { content: [{ type: "text", text: "no such tool" }], isError: true };
      send({ jsonrpc: "2.0", id: m.id, result });
      if (m.params && m.params.name === "tonoman") { pending--; done(); }
    }
    else if (m.method === "ping") send({ jsonrpc: "2.0", id: m.id, result: {} });
    else send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "method not found" } });
  }
});
process.stdin.on("end", () => { ended = true; done(); });
`;

export const cliSource = String.raw`"use strict";
const URL_ = process.env.TONOMAN_BRAIN_URL, TOKEN = process.env.TONOMAN_BRAIN_TOKEN;
const RECEIPTS = process.env.TONOMAN_RECEIPTS === "1";
let CLOUD_TOOLS = [];
try { CLOUD_TOOLS = JSON.parse(process.env.TONOMAN_CLOUD_TOOLS || "[]"); } catch { CLOUD_TOOLS = []; }
const WEB_FETCH = process.env.TONOMAN_WEB_FETCH === "1";
// The worker's own tools a skill on this agent brings (plaud, calendar, meeting-recap): their groups
// are here only when one is (CLI-GRANTED-GROUPS).
const LOCAL = (process.env.TONOMAN_LOCAL_TOOLS || "").split(",").filter(Boolean);
// The tools of the organization's own skills (SKILL-REPO-TOOLS-IN-TURN): run here, by this turn's own
// user, with this turn's own environment — so a model call a tool makes is on this turn's login.
let RUN = [];
try { RUN = JSON.parse(process.env.TONOMAN_RUN_TOOLS || "[]"); } catch { RUN = []; }
const MAX = 6000; // CLI-OUTPUT-BOUNDED
let LIMIT = MAX;

const GROUPS = {
  // "ContextBrain" is what people and the model read (Rod, 11/27: it replaced "context vault"). "vault"
  // stays as a hidden alias, and --vault as another name for --brain, so a turn, a skill or a person
  // that still types them keeps working.
  brain: {
    about: "this person's ContextBrains: their own second brain, and any shared with them",
    commands: {
      list: { route: "brain/list", args: [], about: "List the ContextBrains this person can reach, whose each is, read or write, and the start of each index.md. Run this first." },
      pages: { route: "brain/pages", args: ["--brain", "[--folder]"], about: "A ContextBrain's pages, or a folder's, newest change first (at most 40)." },
      search: { route: "brain/search", args: ["--query", "[--brain]"], about: "Lines containing all the words, across ContextBrains or in one." },
      read: { route: "brain/read", args: ["--brain", "--path"], about: "Read one page; prints its revision, to pass back when you edit it." },
      edit: { route: "brain/edit", args: ["--brain", "--path", "--find", "--replace | --after", "[--note]"], about: "Change ONE place in a page or any text file, in place: --find the exact words (enough of the line to be found only once), then --replace them or add --after them. Everything else in the file stays as it is. Use this, not write, to correct or add to a long file such as a ledger or a log. Find the exact text first with search or read." },
      attach: { route: "brain/attach", args: ["--brain", "--file", "[--path]", "[--note]"], about: "Keep a file the person sent (a photo, a scan, a PDF; a file in this turn's folder) in a ContextBrain, as it is. --path defaults to files/<date>-<name>. Then link it from a page, so it is found again." },
      write: { route: "brain/write", args: ["--brain", "--path", "--note", "--content (or the page on stdin)", "[--revision]"], about: "Create or replace one page and commit it. Pass --revision when editing. Also add the page to index.md or its topic's hub." },
    },
  },
  receipts: {
    about: "file receipts and read the year's totals (Receipts skill)",
    needs: "receipts",
    commands: {
      file: { route: "receipts/file", args: ["--file", "--vendor", "--date YYYY-MM-DD", "--amount", "--category", "--entity", "[--doc-type]", "[--year]", "[--note]", "[--extra]"], about: "File a receipt the person attached (a file in this turn's folder) with its row in the ledger. Every field comes from the document or the person: never guess one — ask. --extra keeps another photo of a receipt already filed: it needs only --file, --vendor, --date and --amount (no category, no entity — it adds no row)." },
      totals: { route: "receipts/totals", args: ["[--year]"], about: "The year's count and totals by category, from the ledger." },
    },
  },
  web: {
    about: "open a public web page from here, as a browser would (web-fetch tool)",
    needs: "web",
    commands: {
      fetch: { route: "web/fetch", args: ["--url", "[--from N]"], about: "Open one public https page and print its title, description and text (5000 characters at a time; --from continues). Use it for a page your web search could not open. Private and internal addresses are refused." },
    },
  },
  plaud: {
    about: "the Plaud recordings you may read, by the login's label (plaud tool)",
    needs: "plaud",
    commands: {
      logins: { route: "tool/plaud/logins", args: [], about: "The Plaud logins you can use here, by label. Your own is 'mine'." },
      list: { route: "tool/plaud/list", args: ["[--login <label>]"], about: "The newest recordings on a login: id, title, when, minutes. Without --login, your own (or the one shared login)." },
      transcript: { route: "tool/plaud/transcript", args: ["--id", "[--login <label>]"], about: "Transcribe one recording and print the whole transcript, with its title, start and length. Kept after the first time.", max: 400000 },
    },
  },
  calendar: {
    about: "the calendars you may read, by label (calendar tool)",
    needs: "calendar",
    commands: {
      list: { route: "tool/calendar/list", args: [], about: "The calendars you can read here, by label." },
      find: { route: "tool/calendar/find", args: ["--from <ISO time>", "--to <ISO time>", "[--calendars <label,label>]"], about: "Entries around a stretch of time (padded either side): title, start, end, attendees, which calendar. Without --calendars, every one you can read." },
      day: { route: "tool/calendar/day", args: ["[--calendars <label,label>]"], about: "Today in the tenant's time zone, worked out exactly: what is left, every overlap, back-to-back stretches and the best free block." },
    },
  },
  "meeting-recap": {
    about: "file a meeting's recap (meeting-recap skill)",
    needs: "meeting-recap",
    commands: {
      file: { route: "tool/meeting-recap/file", args: ["--id", "[--login <label>]", "[--copy <keyword>]", "the recap on stdin: <<'RECAP' … RECAP (or --recap-file <path>)"], about: "File one recording's recap in the second brain, with its transcript. The recap is plain text, one label per line: Summary:, Highlights:, Decisions:, Follow-ups:, Participants: (a list is one '- ' line per item), and Meeting:, Route: and Alignment: when asked for. Never braces: the shell refuses them with quotes. It is checked before it is filed; a refusal says what to fix.", stdin: "recap" },
      skip: { route: "tool/meeting-recap/skip", args: ["--id", "[--login <label>]", "[--copy <keyword>]", "--reason <why it is not a meeting to file>"], about: "Close one recording as not filed, with the reason: no speech, a test press, a few words, not a meeting. Read its transcript first. It is then done and is not asked about again." },
    },
  },
};

const out = (s) => process.stdout.write(s.length > LIMIT ? s.slice(0, LIMIT) + "\n… " + (s.length - LIMIT) + " more characters not shown; narrow the request (a folder, a smaller page).\n" : s.endsWith("\n") ? s : s + "\n");
const fail = (s, code = 1) => { process.stderr.write(s + "\n"); process.exit(code); };
// The tools a Tonoman Cloud serves this agent (D-CLOUD-TOOLS): each a group whose commands go to the
// broker under /cloud/<group>/<command>, which carries them to the Cloud.
for (const t of CLOUD_TOOLS) {
  if (!t || typeof t.name !== "string" || GROUPS[t.name]) continue;
  const commands = {};
  for (const [c, x] of Object.entries(t.commands || {})) commands[c] = { route: "cloud/" + t.name + "/" + c, args: x.args || [], about: x.about || "", stdin: x.stdin };
  GROUPS[t.name] = { about: t.about || "", cloud: true, commands };
}
GROUPS.vault = { ...GROUPS.brain, hidden: true };
const available = (g) => !GROUPS[g].needs || (GROUPS[g].needs === "receipts" && RECEIPTS) || (GROUPS[g].needs === "web" && WEB_FETCH) || LOCAL.includes(GROUPS[g].needs);

function help(group) {
  if (!group) {
    const lines = ["tonoman <group> <command> [--arg value …]", ""];
    for (const [g, d] of Object.entries(GROUPS)) if (available(g) && !d.hidden) lines.push("  " + g.padEnd(10) + d.about);
    if (RUN.length) lines.push("  " + "run".padEnd(10) + "your organization's own tools: " + RUN.map((t) => t.name).join(", "));
    lines.push("", "tonoman <group> --help   the group's commands and their arguments");
    return lines.join("\n");
  }
  const d = GROUPS[group];
  const lines = ["tonoman " + group + " — " + d.about, ""];
  for (const [c, x] of Object.entries(d.commands)) lines.push("  " + c + " " + x.args.join(" "), "      " + x.about);
  return lines.join("\n");
}

function parse(argv) {
  const body = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) fail("Unexpected '" + a + "'. See tonoman --help.", 2);
    const key = a.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) body[key] = true;
    else { body[key] = next; i++; }
  }
  return body;
}

async function stdin() {
  if (process.stdin.isTTY) return "";
  let s = "";
  for await (const c of process.stdin) s += c;
  return s;
}

(async () => {
  const [group, cmd, ...rest] = process.argv.slice(2);
  if (!group || group === "--help" || group === "help") return out(help());
  if (group === "run") {
    if (!RUN.length) fail("None of your organization's own tools are on for this agent.", 3);
    if (!cmd || cmd === "--help" || cmd === "help") return out(["tonoman run <tool> [its own arguments]", "", ...RUN.map((t) => "  " + t.name.padEnd(12) + (t.about || "")), "", "tonoman run <tool> --help   the tool's own help"].join("\n"));
    const tool = RUN.find((t) => t.name === cmd);
    if (!tool) fail("No tool '" + cmd + "' here. See tonoman run --help.", 2);
    LIMIT = 20000;
    return require("node:child_process").execFile(process.execPath, [tool.script, ...rest], { env: process.env, maxBuffer: 1 << 26 }, (err, so, se) => {
      out(String(so) + (se ? String(se) : ""));
      process.exit(err ? (typeof err.code === "number" ? err.code : 1) : 0);
    });
  }
  if (!GROUPS[group]) fail("No command group '" + group + "'. See tonoman --help.", 2);
  if (!available(group)) fail(group === "receipts" ? "Receipts is not on for this agent, so tonoman receipts does nothing here." : group === "web" ? "Web fetch is not granted to this agent, so tonoman web does nothing here." : "Not available here.", 3);
  if (!cmd || cmd === "--help" || cmd === "help") return out(help(group));
  const spec = GROUPS[group].commands[cmd];
  if (!spec) fail("No command '" + group + " " + cmd + "'. See tonoman " + group + " --help.", 2);
  if (!URL_ || !TOKEN) fail("tonoman is not connected in this turn.", 4);
  const body = parse(rest);
  // --vault is the name people and the model read; the broker still takes it as "brain".
  if (body.vault !== undefined) { body.brain = body.vault; delete body.vault; }
  // A command whose whole answer is the point (a transcript) says how much it may print.
  if (spec.max) LIMIT = spec.max;
  // CLI-INPUT-FROM-A-FILE: what a command reads from standard input may come from a file the agent
  // wrote instead, --<arg>-file <path>: a recap or a page written to a file is passed as it is, and
  // never as JSON inside a shell command (which a harness may refuse to run).
  const vaultWrite = (group === "vault" || group === "brain") && cmd === "write";
  const fromKey = spec.stdin || (vaultWrite ? "content" : "");
  if (fromKey && typeof body[fromKey + "File"] === "string") {
    try { body[fromKey] = require("node:fs").readFileSync(body[fromKey + "File"], "utf8"); }
    catch (e) { fail("Could not read " + body[fromKey + "File"] + ": " + e.message, 2); }
    delete body[fromKey + "File"];
  }
  if (vaultWrite && typeof body.content !== "string") body.content = await stdin();
  // A Cloud tool's command names the argument it reads from standard input when not given.
  if (spec.stdin && typeof body[spec.stdin] !== "string" && body.remove === undefined) body[spec.stdin] = await stdin();
  let r;
  try {
    r = await fetch(URL_ + "/" + spec.route, { method: "POST", headers: { authorization: "Bearer " + TOKEN, "content-type": "application/json" }, body: JSON.stringify(body) });
  } catch {
    fail("Tonoman could not be reached just now.", 5);
  }
  const text = await r.text();
  if (!r.ok) { out(text); process.exit(r.status === 401 ? 4 : 1); }
  out(text);
})();
`;
