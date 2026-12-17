// `tonoman` — the one command every agent has in every turn (Tonoman Cloud docs/definition/objects/
// cli.md, D-CAPABILITIES-AS-CLI). It replaces the MCP brain tool: an MCP tool puts its whole schema in
// every model call, a command costs one paragraph and is learned with `--help`.
//
// The script is written to the broker's scratch folder at start (like the MCP shim was) and run by
// the turn's shell. Who it acts for is the turn's token in its environment, checked by the broker on
// every call (CLI-ACTS-AS-SPEAKER); a token whose turn has ended is refused (CLI-DIES-WITH-TURN).

import { promises as fs } from "node:fs";
import * as path from "node:path";

/** What the agent's context says about `tonoman`: one paragraph, however many commands there are
 *  (CLI-SMALL-CONTEXT). */
export const CLI_NOTE = [
  "You have one command-line tool, `tonoman`, and no other program. It reaches the context vaults this person",
  "can read and write (and, where they are on, Receipts and the tools your organization gives you). Run `tonoman --help` to see its groups and",
  "`tonoman <group> --help` for each command's arguments. Start with `tonoman vault list`.",
].join("\n");

/** `tonoman` as ONE MCP tool, for a harness that must not have a shell (Codex): the tool takes the
 *  command's arguments and runs the very same CLI. One short schema, however many commands. */
export const toolShimSource = String.raw`"use strict";
const { execFile } = require("node:child_process");
const tool = {
  name: "tonoman",
  description: "Tonoman's one command. Pass its arguments as a list, e.g. [\"vault\",\"list\"]. Start with [\"--help\"]; [\"<group>\",\"--help\"] lists a group's commands and arguments.",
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
// v1: the broker (TONOMAN_BRAIN_URL, TONOMAN_BRAIN_TOKEN). v2: the worker's own loopback server for its tools (TONOMAN_LOCAL_URL), with the turn token as the bearer.
const URL_ = process.env.TONOMAN_BRAIN_URL || process.env.TONOMAN_LOCAL_URL, TOKEN = process.env.TONOMAN_BRAIN_TOKEN || (process.env.TONOMAN_LOCAL_URL ? process.env.TONOMAN_TOKEN : undefined);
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

const FILING_RULES = [
  "Research and save, in this order:",
  "1. Research with real sources. Name them on the page.",
  "2. Choose the place from 'tonoman vault list': only a vault marked write. Use its index.md, or its sections when it has none. Read the section page of the folder you chose.",
  "3. File the page the way that folder files its pages: name it like the pages beside it. Add one line (a link and a short summary) to the section page's '## Pages' list, and the name to the folder's .order file when it has one. Use 'tonoman vault edit' for those two files and change nothing else in them.",
  "4. If the person says the material is internal (from an employer or a client), put this line under the page title: **Internal note: <source> material, not for public use.** Never save it in a vault that is shared beyond the person.",
  "5. If two places fit equally well, ask ONE question that names both, and save nothing until the person answers.",
  "6. When it is saved, reply in one line: the vault, the folder and the page name, then the hub: and git: links that the save printed.",
].join("\n");

const GROUPS = {
  // "Context vault" is what people and the model read (D-BRAIN-IS-CONTEXT-VAULT in Tonoman Cloud);
  // the broker's routes keep their old name, which nobody reads. "brain" stays as a hidden alias, so a
  // turn, a skill or a person that still types it keeps working.
  vault: {
    about: "the context vaults this person can reach",
    commands: {
      list: { route: "brain/list", args: [], about: "List the context vaults this person can reach, whose each is, read or write, and the start of each index.md. Run this first." },
      pages: { route: "brain/pages", args: ["--vault", "[--folder]"], about: "A vault's pages, or a folder's, newest change first (at most 40)." },
      search: { route: "brain/search", args: ["--query", "[--vault]"], about: "Lines containing all the words, across vaults or in one." },
      read: { route: "brain/read", args: ["--vault", "--path"], about: "Read one page; prints its revision, to pass back when you edit it." },
      edit: { route: "brain/edit", args: ["--vault", "--path", "--find", "--replace | --after", "[--note]"], about: "Change ONE place in a page or any text file, in place: --find the exact words (enough of the line to be found only once), then --replace them or add --after them. Everything else in the file stays as it is. Use this, not write, to correct or add to a long file such as a ledger or a log. Find the exact text first with search or read." },
      research: { route: "", text: FILING_RULES, args: [], about: "How to research something and save it as a page in the best vault: where to put it and how to file it. Read this before you save researched material." },
      write: { route: "brain/write", args: ["--vault", "--path", "--note", "--content (or the page on stdin)", "[--revision]"], about: "Create or replace one page and commit it. Pass --revision when editing. Also add the page to index.md or its topic's hub." },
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
      fetch: { route: "web/fetch", args: ["<address> | --url <address>", "[--from N]"], about: "Open one public https page and print its title, description and text (5000 characters at a time; --from continues). Use it for a page your web search could not open. Private and internal addresses are refused." },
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
GROUPS.brain = { ...GROUPS.vault, hidden: true };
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

// tonoman web fetch <address>: the address may be the first word, as an agent writes it, or --url <address>. A second loose word, or both forms, is refused with the syntax: nothing is guessed.
function webFetchArgs(argv) {
  const loose = [];
  const flags = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      flags.push(a);
      if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) flags.push(argv[++i]);
    } else loose.push(a);
  }
  const hasUrl = flags.includes("--url");
  if (loose.length > 1 || (loose.length === 1 && hasUrl)) fail("Say the page once: tonoman web fetch <address> [--from N], or tonoman web fetch --url <address> [--from N].", 2);
  return loose.length === 1 ? ["--url", loose[0], ...flags] : flags;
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

// The most a page may be: Cloud's own limit, in bytes. A page over it is refused here, before it is sent, and never held in memory past the limit.
const MAX_PAGE_BYTES = 2 * 1024 * 1024;
const tooBig = () => fail("The page is larger than 2 MB (" + MAX_PAGE_BYTES + " bytes). Nothing was sent. Write a shorter page, or split it.", 2);

// All of standard input. With max, it stops reading as soon as more than max bytes have come (at most one more chunk is held).
async function stdin(max) {
  if (process.stdin.isTTY) return "";
  const chunks = [];
  let n = 0;
  for await (const c of process.stdin) {
    n += c.length;
    if (max && n > max) { process.stdin.destroy(); tooBig(); }
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString("utf8");
}

// In a v2 turn the worker gives TONOMAN_API_URL and TONOMAN_TOKEN (the turn token). The vault commands then call Tonoman Cloud's API, which serves the
// vaults; there is no local broker and no copy of a vault here. Without them, the broker above is used, as in v1.
const API = process.env.TONOMAN_API_URL, TT = process.env.TONOMAN_TOKEN;
const CLOUD = !!(API && TT);
const API_OK = /^https?:\/\/[A-Za-z0-9.-]+(:[0-9]{1,5})?(\/[A-Za-z0-9._~\/-]*)?$/;
const TT_OK = /^tt1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

// One short-lived command: "connection: close", so no socket is still open when it exits. On Windows an open one ends the process with a libuv
// assertion (exit code 3221226505) instead of the command's own exit code.
async function cloudCall(method, pathAndQuery, payload) {
  let r;
  try {
    r = await fetch(API.replace(/\/+$/, "") + pathAndQuery, { method, headers: { authorization: "Bearer " + TT, connection: "close", ...(payload === undefined ? {} : { "content-type": "application/json" }) }, body: payload === undefined ? undefined : JSON.stringify(payload) });
  } catch {
    fail("Tonoman could not be reached just now.", 5);
  }
  const text = await r.text();
  let j = null;
  try { j = JSON.parse(text); } catch { j = null; }
  return { r, j };
}

// Cloud's refusal, said in its own words. 401 is exit 4 (the turn's access ended); the token is never printed.
function refused(r, j) {
  let m = j && typeof j.message === "string" && j.message ? j.message : "Tonoman answered " + r.status + ".";
  // A write that lost to a newer change: say what to read again, so the page is not saved over it.
  if (j && j.error === "revision_changed" && typeof j.revision === "string") m += "\nThe page is now at revision: " + j.revision + ". Read it again, redo your change on it, and do not say it was saved.";
  out(m);
  process.exit(r.status === 401 ? 4 : 1);
}

async function cloudGet(pathAndQuery) {
  const { r, j } = await cloudCall("GET", pathAndQuery);
  if (!r.ok) refused(r, j);
  if (!j || typeof j !== "object") { out("Tonoman answered in a way this command does not understand."); process.exit(1); }
  return j;
}

const pickVault = (vaults, ref) => {
  const q = String(ref === undefined || ref === true ? "" : ref).trim();
  return q ? vaults.find((v) => v.id === q) || vaults.find((v) => String(v.name).toLowerCase() === q.toLowerCase()) : undefined;
};

// A page is named by a path inside the vault. Checked here, before any call.
function pagePath(body, base) {
  const pg = typeof body.path === "string" ? body.path : "";
  const parts = pg.split("/");
  if (!pg || pg.startsWith("/") || pg.includes("\\") || parts.some((x) => x === "" || x === "." || x === ".." || x.toLowerCase() === ".git")) fail("Say which page, as a path inside the vault: --path notes/page.md (no .git part).", 2);
  return { pg, url: base + "/" + parts.map(encodeURIComponent).join("/") };
}

// Where a saved page is on the web, when Cloud says: its page in the Hub and its file on the git host.
const savedLinks = (j) => (j && j.hubUrl ? "\nhub: " + j.hubUrl : "") + (j && j.gitUrl ? "\ngit: " + j.gitUrl : "");

// write and edit on Cloud's PUT of a page: the whole page and the revision it was read at. Cloud decides who may write and keeps the history.
async function cloudWrite(cmd, v, base, body) {
  if (v.mode !== "write") { out(v.name + " is read only for this person. Nothing was changed."); process.exit(1); }
  const { pg, url } = pagePath(body, base);
  const note = typeof body.note === "string" ? body.note.split("\n")[0].trim().slice(0, 200) : "";
  const put = (markdown, basedOn) => cloudCall("PUT", url, { markdown, ...(basedOn ? { basedOn } : {}), ...(note ? { message: note } : {}) });
  if (cmd === "write") {
    let md = "";
    if (typeof body.contentFile === "string") {
      // At most one byte over the limit is read: enough to know the file is too big.
      const fs = require("node:fs");
      let buf = Buffer.alloc(0);
      try {
        const fd = fs.openSync(body.contentFile, "r");
        try {
          const room = Buffer.alloc(MAX_PAGE_BYTES + 1);
          buf = room.subarray(0, fs.readSync(fd, room, 0, room.length, 0));
        } finally { fs.closeSync(fd); }
      } catch (e) { fail("Could not read " + body.contentFile + ": " + e.message, 2); }
      if (buf.length > MAX_PAGE_BYTES) tooBig();
      md = buf.toString("utf8");
    } else md = typeof body.content === "string" ? body.content : await stdin(MAX_PAGE_BYTES); // an argument cannot reach 2 MB: the system's own limit is far lower
    if (!md.trim()) fail("Nothing to write: give the page with --content, --content-file, or on standard input.", 2);
    const { r, j } = await put(md, typeof body.revision === "string" ? body.revision : "");
    if (!r.ok) return refused(r, j);
    return out("Saved " + pg + ".\nrevision: " + (j && j.revision) + savedLinks(j));
  }
  // edit: change the ONE place that --find names, on the page as it is now.
  const find = typeof body.find === "string" ? body.find : "";
  const replace = typeof body.replace === "string" ? body.replace : undefined;
  const after = typeof body.after === "string" ? body.after : undefined;
  if (!find) fail("Say which words to find (--find): enough of the line that it is found only once.", 2);
  if ((replace === undefined) === (after === undefined)) fail("Give --replace (what to put there instead) or --after (what to add after it): one of them.", 2);
  const into = replace !== undefined ? replace : find + after;
  if (into === find) fail("That would change nothing.", 2);
  // If the page changed between the read and the write, read it again once and apply the same change to the new text.
  for (let attempt = 0; attempt < 2; attempt++) {
    const page = await cloudGet(url);
    if (typeof page.markdown !== "string") { out("Tonoman answered in a way this command does not understand."); process.exit(1); }
    const n = page.markdown.split(find).length - 1;
    if (n === 0) { out("That text is not in " + pg + ". Nothing was changed. Read the page and copy the exact words."); process.exit(1); }
    if (n > 1) { out("That text is found " + n + " times in " + pg + "; use more of the line so it is found once. Nothing was changed."); process.exit(1); }
    const at = page.markdown.indexOf(find);
    const { r, j } = await put(page.markdown.slice(0, at) + into + page.markdown.slice(at + find.length), page.revision);
    if (r.ok) return out("Edited " + pg + ".\nrevision: " + (j && j.revision) + savedLinks(j));
    if (!(r.status === 409 && j && j.error === "revision_changed") || attempt === 1) return refused(r, j);
  }
}

async function cloudVault(cmd, body) {
  const list = await cloudGet("/v1/turn/vaults");
  if (!Array.isArray(list.vaults)) { out("Tonoman answered in a way this command does not understand."); process.exit(1); }
  const vaults = list.vaults;
  if (cmd === "list") {
    if (!vaults.length) return out("This person reaches no context vaults.");
    return out(vaults.map((v) => "## " + v.name + " (" + v.mode + ")\nid: " + v.id + (v.index ? "\nindex.md (start):\n" + v.index : "")).join("\n\n"));
  }
  if (cmd === "search") {
    const q = typeof body.query === "string" ? body.query : "";
    if (!q.trim()) { out("query is required"); process.exit(1); }
    let v;
    if (body.vault !== undefined) {
      v = pickVault(vaults, body.vault);
      if (!v) { out("No vault called \"" + String(body.vault) + "\" is within reach."); process.exit(1); }
    }
    const j = await cloudGet((v ? "/v1/turn/vaults/" + encodeURIComponent(v.id) + "/search" : "/v1/turn/search") + "?q=" + encodeURIComponent(q));
    const hits = Array.isArray(j.hits) ? j.hits.slice(0, 40) : [];
    // A vault that could not be searched is said, so the model does not take "nothing found" for "nothing there".
    const missed = Array.isArray(j.notSearched) && j.notSearched.length ? "\n\nCould not search " + j.notSearched.join(", ") + " just now — say so rather than guessing." : "";
    if (!hits.length) return out("Nothing found for \"" + q + "\"." + missed);
    const groups = new Map();
    const names = new Map();
    for (const h of hits) {
      const id = v ? v.id : h.vault;
      if (!groups.has(id)) groups.set(id, []);
      if (!names.has(id)) names.set(id, h.vaultName || (v ? v.name : (vaults.find((x) => x.id === id) || {}).name) || id);
      // A hit of line 0 is a title, not a line.
      groups.get(id).push(h.line > 0 ? h.path + ":" + h.line + ": " + h.text : h.path + ": " + h.text);
    }
    return out([...groups].map(([id, lines]) => "## " + names.get(id) + "\n" + lines.join("\n")).join("\n\n") + missed);
  }
  // pages and read name one vault.
  const v = pickVault(vaults, body.vault);
  if (!v) {
    if (body.vault === undefined || body.vault === true) fail("Say which vault: --vault <name or id>.", 2);
    out("No vault called \"" + String(body.vault) + "\" is within reach.");
    process.exit(1);
  }
  const base = "/v1/turn/vaults/" + encodeURIComponent(v.id) + "/pages";
  if (cmd === "edit" || cmd === "write") return cloudWrite(cmd, v, base, body);
  if (cmd === "pages") {
    const folder = typeof body.folder === "string" ? body.folder.trim() : "";
    const j = await cloudGet(base + (folder ? "?folder=" + encodeURIComponent(folder) : ""));
    const all = Array.isArray(j.pages) ? j.pages : [];
    const pages = all.slice(0, 40);
    const where = folder ? v.name + " — " + folder : v.name;
    if (!pages.length) return out("No pages in " + where + ".");
    const total = typeof j.total === "number" ? j.total : pages.length;
    // Cloud may send no total. When 40 came, that is the most it sends: more may follow.
    const more = total > pages.length ? "\n…and " + (total - pages.length) + " more; name a folder to narrow it." : typeof j.total !== "number" && all.length >= 40 ? "\nThese are the newest 40; name a folder to see others." : "";
    // A page with no commit date yet has no day.
    return out("## " + where + " (" + total + " pages, newest change first)\n" + pages.map((p) => (p.changedAt ? String(p.changedAt).slice(0, 10) + " " : "") + p.path).join("\n") + more);
  }
  // read
  const { url } = pagePath(body, base);
  const j = await cloudGet(url);
  if (typeof j.markdown !== "string") { out("Tonoman answered in a way this command does not understand."); process.exit(1); }
  return out("revision: " + j.revision + "\n\n" + j.markdown);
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
  if (spec.text) return out(spec.text);
  if (CLOUD && (group === "vault" || group === "brain")) {
    if (!API_OK.test(API) || !TT_OK.test(TT)) fail("tonoman is not connected in this turn.", 4);
    return cloudVault(cmd, parse(rest));
  }
  if (!URL_ || !TOKEN) fail("tonoman is not connected in this turn.", 4);
  const body = parse(group === "web" && cmd === "fetch" ? webFetchArgs(rest) : rest);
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

/** Writes the `tonoman` command into `tools`: the CLI script (the text of `cliSource`, the one source) and `bin/tonoman`, a folder that holds that wrapper and nothing else, which
 *  runs the script with an absolute `node` (so nothing else need be reachable). The broker (v1) and the v2 worker both call it. With `shared`, the folders are made readable and
 *  runnable by every user, and the files are the owner's to write only: a turn's own Linux user can run `tonoman`, not replace it. Returns the folder to put on a turn's PATH. */
export async function installCli(tools: string, node: string, shared: boolean): Promise<{ binDir: string; cliPath: string }> {
  const binDir = path.join(tools, "bin");
  const cliPath = path.join(tools, "tonoman-cli.cjs");
  await fs.mkdir(binDir, { recursive: true });
  await fs.writeFile(cliPath, cliSource, { mode: 0o644 });
  const wrapper = path.join(binDir, "tonoman");
  await fs.writeFile(wrapper, `#!/bin/sh
exec ${JSON.stringify(node)} ${JSON.stringify(cliPath)} "$@"
`, { mode: 0o755 });
  // A file is made with the worker's umask applied, so a strict one would hide them: the modes are set by name.
  if (shared) for (const p of [tools, binDir, wrapper, cliPath]) await fs.chmod(p, p === cliPath ? 0o644 : 0o755);
  return { binDir, cliPath };
}
