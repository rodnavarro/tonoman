#!/usr/bin/env node
// tonoman — drive your Tonoman from your coding agent (Claude Code, Codex) or a terminal.
//
//   tonoman login <address>          sign in once, in your browser (the same sign-in as the Hub)
//   tonoman get agents               your team's agents, their Slack, plan and skills
//   tonoman get contextbrains        the ContextBrains you can reach
//   …                                tonoman help lists every command
//
// The grammar is kubectl's: a verb, a resource, a name, then flags. Every command is one call to
// your Tonoman's connector (the same tools Claude and ChatGPT reach), in your name, with what your
// account may do. The sign-in is OAuth with PKCE: the browser signs you in and Tonoman sends a code
// back to this computer only; the token is kept in ~/.tonoman/cloud.json, readable by you alone.
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync, chmodSync, existsSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { auth } from "@modelcontextprotocol/sdk/client/auth.js";

const DIR = join(homedir(), ".tonoman");
/** Tonoman Cloud's own address, unless a login named another (a local stack, a self-hosted Tonoman). */
const DEFAULT_API = process.env.TONOMAN_API_URL || "https://api.tonoman.com/mcp";
const FILE = join(DIR, "cloud.json");
const SELF = fileURLToPath(import.meta.url);

const load = () => {
  try {
    return JSON.parse(readFileSync(FILE, "utf8"));
  } catch {
    return {};
  }
};
const save = (s) => {
  mkdirSync(DIR, { recursive: true });
  writeFileSync(FILE, JSON.stringify(s, null, 2));
  try {
    chmodSync(FILE, 0o600);
  } catch {
    /* Windows keeps it in the user's own folder */
  }
};
const fail = (msg, code = 1) => {
  process.stderr.write(msg + "\n");
  process.exit(code);
};

/** What the SDK needs to sign in and stay signed in; everything kept in ~/.tonoman/cloud.json. */
function provider(redirectUrl, onRedirect) {
  return {
    get redirectUrl() {
      return redirectUrl;
    },
    get clientMetadata() {
      return { client_name: "tonoman CLI", redirect_uris: [redirectUrl], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" };
    },
    clientInformation: () => load().client,
    saveClientInformation: (client) => save({ ...load(), client }),
    tokens: () => load().tokens,
    saveTokens: (tokens) => save({ ...load(), tokens, signedInAt: new Date().toISOString() }),
    saveCodeVerifier: (codeVerifier) => save({ ...load(), codeVerifier }),
    codeVerifier: () => load().codeVerifier,
    redirectToAuthorization: async (url) => onRedirect(url),
  };
}

function openBrowser(url) {
  const [cmd, args] = process.platform === "win32" ? ["cmd", ["/c", "start", "", url.replace(/&/g, "^&")]] : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  try {
    spawn(cmd, args, { stdio: "ignore", detached: true }).unref();
  } catch {
    /* the link is printed too */
  }
}

/** `tonoman login <address>`: starts a helper that waits for the browser's answer, opens the browser,
 *  prints the link and returns at once, so an agent's command time limit never cuts a sign-in short. */
async function login(address, docs) {
  const was = load();
  const api = address || was.api || DEFAULT_API;
  // --docs names the site with this Tonoman's docs (a local stack); tonoman.com otherwise.
  save({ api: new URL(api).toString(), pending: true, ...(docs || was.docs ? { docs: docs || was.docs } : {}) });
  const child = spawn(process.execPath, [SELF, "__await-login"], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
  const url = await new Promise((resolve, reject) => {
    let out = "";
    child.stdout.on("data", (d) => {
      out += d;
      const m = /^LINK (\S+)/m.exec(out);
      if (m) resolve(m[1]);
      const e = /^ERROR (.+)/m.exec(out);
      if (e) reject(new Error(e[1]));
    });
    child.on("exit", () => reject(new Error("the sign-in helper stopped")));
    setTimeout(() => reject(new Error("Tonoman did not answer in 20 seconds")), 20_000);
  }).catch((e) => fail(`Could not start the sign-in: ${e.message}`));
  child.stdout.destroy();
  child.unref();
  openBrowser(url);
  console.log(`Sign in to Tonoman in your browser. If it did not open, open this link:\n\n${url}\n\nSign in with the account you use for Tonoman and click Allow. Then run the command again.`);
  process.exit(0);
}

/** The helper: a one-time page on this computer that takes the browser's answer, for 15 minutes. */
async function awaitLogin() {
  const api = load().api;
  const server = createServer();
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const redirect = `http://127.0.0.1:${server.address().port}/callback`;
  const p = provider(redirect, (url) => process.stdout.write(`LINK ${url.toString()}\n`));
  try {
    const first = await auth(p, { serverUrl: api });
    if (first === "AUTHORIZED") {
      save({ ...load(), pending: false });
      process.stdout.write(`LINK ${api}\n`);
      process.exit(0);
    }
  } catch (e) {
    process.stdout.write(`ERROR ${e.message}\n`);
    process.exit(1);
  }
  const done = (code) => setTimeout(() => process.exit(code), 500);
  setTimeout(() => done(1), 15 * 60_000);
  server.on("request", async (req, res) => {
    const u = new URL(req.url, redirect);
    if (u.pathname !== "/callback") return res.writeHead(404).end();
    const code = u.searchParams.get("code");
    const page = (title, text) => res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(`<!doctype html><title>${title}</title><body style="font-family:system-ui;max-width:32rem;margin:4rem auto;line-height:1.5"><h1>${title}</h1><p>${text}</p></body>`);
    if (!code) {
      save({ ...load(), pending: false, refused: u.searchParams.get("error_description") || "refused" });
      page("Not connected", "Tonoman was not connected. You can close this tab and try again.");
      return done(1);
    }
    try {
      await auth(p, { serverUrl: api, authorizationCode: code });
      save({ ...load(), pending: false, refused: undefined });
      page("Connected", "Your agent is connected to Tonoman. Close this tab and go back to your agent.");
      done(0);
    } catch (e) {
      save({ ...load(), pending: false, refused: e.message });
      page("Not connected", `Something went wrong: ${String(e.message).slice(0, 200)}. Close this tab and run tonoman login again.`);
      done(1);
    }
  });
}

/** One call to the connector, signed in. */
async function call(tool, args = {}, soft = false) {
  const s = load();
  if (s.pending && !s.tokens) fail("The sign-in is not finished: finish it in the browser, then run the command again.", 3);
  // First use: the browser opens to sign in, with no step to remember (CLI-PERSON-SIGNS-IN).
  if (!s.tokens) return login(s.api);
  const p = provider("http://127.0.0.1/callback", () => fail("Your sign-in has ended. Run: tonoman login", 3));
  const client = new Client({ name: "tonoman-cli", version: "0.1.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(s.api), { authProvider: p })).catch((e) => fail(`Could not reach Tonoman at ${s.api}: ${e.message}`, 4));
  const r = await client.callTool({ name: tool, arguments: args }).catch((e) => fail(`${tool}: ${e.message}`, 4));
  await client.close().catch(() => {});
  const text = (r.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
  if (r.isError) {
    if (soft) return null;
    fail(text || `${tool} failed`, 1);
  }
  return text;
}

async function tools() {
  const s = load();
  if (!s.tokens) return login(s.api);
  const client = new Client({ name: "tonoman-cli", version: "0.1.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(s.api), { authProvider: provider("http://127.0.0.1/callback", () => fail("Your sign-in has ended. Run: tonoman login", 3)) }));
  const { tools } = await client.listTools();
  await client.close().catch(() => {});
  return tools.map((t) => `${t.name.padEnd(22)} ${t.description?.split(". ")[0] ?? ""}`).join("\n");
}

/** `--name value` and `-x value` flags, the rest in order. */
function parse(argv) {
  const flags = {}, rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split("=", 2);
      flags[k] = v ?? (argv[i + 1] && !argv[i + 1].startsWith("-") ? argv[++i] : "true");
    } else if (/^-[a-z]$/.test(a)) flags[a.slice(1)] = argv[++i];
    else rest.push(a);
  }
  return { flags, rest };
}

const RESOURCE = {
  agents: "agents", agent: "agents",
  contextbrains: "contextbrains", contextbrain: "contextbrains", cb: "contextbrains", brains: "contextbrains", brain: "contextbrains",
  skills: "skills", skill: "skills",
  pages: "pages", page: "page",
  policies: "policies", policy: "policy",
};

/** A ContextBrain by its id, or by its name as `tonoman get contextbrains` shows it. */
async function brainId(named) {
  if (!named) fail("Name the ContextBrain: -c <name or id> (see tonoman get contextbrains)", 2);
  if (/^[0-9a-f-]{36}$/i.test(named)) return named;
  const lines = (await call("context_vaults")).split("\n");
  const hit = lines.find((l) => l.toLowerCase().includes(`  ${named.toLowerCase()}`)) ?? lines.find((l) => l.toLowerCase().includes(named.toLowerCase()));
  const id = hit && /^([0-9a-f-]{36})/i.exec(hit.trim())?.[1];
  if (!id) fail(`No ContextBrain called "${named}". See: tonoman get contextbrains`, 2);
  return id;
}

/** Where Tonoman's docs are: the site the login named (a local stack), else tonoman.com. */
const docsSite = () => (load().docs || process.env.TONOMAN_DOCS_URL || "https://tonoman.com").replace(/\/+$/, "");

const fetchText = async (url) => {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: ${r.status}`);
  return r.text();
};

/** PURE: the docs and guides an index (llms.txt) lists, as {title, url, gist}. */
export function docsIndex(llms) {
  const out = [];
  let on = false;
  for (const line of llms.split("\n")) {
    if (line.startsWith("## ")) on = /^## (Docs|Guides)\b/.test(line);
    const m = on && /^- \[([^\]]+)\]\((\S+?\.md)\)(?::\s*(.*))?$/.exec(line);
    if (m) out.push({ title: m[1], url: m[2], gist: m[3] ?? "" });
  }
  return out;
}

/** PURE: how well a page answers the words asked: each word found counts, in the title most. */
export function docsScore(words, title, text) {
  const t = title.toLowerCase();
  const b = text.toLowerCase();
  return words.reduce((n, w) => n + (t.includes(w) ? 10 : 0) + Math.min(b.split(w).length - 1, 20), 0);
}

/** `tonoman explain [topic or question]`, as kubectl explain: Tonoman's own docs, the same pages as
 *  tonoman.com/docs. No words: the list of topics. Words: the pages that answer them best. */
async function explain(words) {
  const index = docsIndex(await fetchText(`${docsSite()}/llms.txt`));
  if (!index.length) fail(`No docs found at ${docsSite()}`);
  if (!words.length) return `Tonoman's docs (tonoman explain <topic or question>):\n\n${index.map((d) => `- ${d.title}${d.gist ? `: ${d.gist}` : ""}`).join("\n")}`;
  const asked = words.join(" ").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2);
  const pages = await Promise.all(index.map(async (d) => ({ ...d, text: await fetchText(d.url).catch(() => "") })));
  const best = pages.map((p) => ({ ...p, score: docsScore(asked, p.title, p.text) })).filter((p) => p.score > 0).sort((x, y) => y.score - x.score).slice(0, 2);
  if (!best.length) return `Nothing in the docs about "${words.join(" ")}". Run tonoman explain for the list of topics.`;
  const cap = 12_000;
  return best.map((p) => `${p.text.length > cap ? `${p.text.slice(0, cap)}\n\n[…cut: the whole page is ${p.url}]` : p.text}\n\n(from ${p.url.replace(/\.md$/, "")})`).join("\n\n---\n\n");
}

const stdin = async () => {
  if (process.stdin.isTTY) return "";
  let s = "";
  for await (const c of process.stdin) s += c;
  return s;
};

const HELP = `tonoman — your Tonoman, from your coding agent or terminal

Sign in
  tonoman login [address]            sign in; the first command you run does this by itself
  tonoman whoami                     who you are signed in as, and where
  tonoman logout

Agents and skills
  tonoman get agents                 your team's agents: Slack, AI plan, model, skills, Hub link
  tonoman get skills -a <agent>      one agent's skills
  tonoman add skill <name> -a <agent>
  tonoman delete skill <name> -a <agent>
  tonoman try agent <agent> "<message>" [--conversation <id>]

Research
  tonoman research "<request>" [-a <agent>]   an agent researches it and saves the page in the best ContextBrain you can write; answers with a job id
  tonoman research status <id>       running, or the reply with where the page is saved and its links

ContextBrains (your second brain)
  tonoman get contextbrains          the ContextBrains you can reach (also: cb)
  tonoman get pages -c <brain>       a ContextBrain's pages
  tonoman get page <path> -c <brain> one page, with its revision
  tonoman apply page <path> -c <brain> [--based-on <revision>] [--message "…"]   the page comes on stdin, or --file <path>
  tonoman delete page <path> -c <brain> --based-on <revision>

Policies
  tonoman get policies
  tonoman draft policy <slug> -c <brain>      tonoman publish policy <slug> -c <brain>

How Tonoman works
  tonoman explain                    the topics of Tonoman's docs
  tonoman explain <topic or question>   the docs pages that answer it, e.g. tonoman explain where is my SecondBrain kept

Anything else
  tonoman tools                     every tool your Tonoman offers
  tonoman call <tool> --<arg> <value> …
`;

/** The Tonoman tool a `tonoman research …` command calls, with its arguments; or the words to say when the command is not complete. */
export function researchCall(rest, agent) {
  if (rest[0] === "status") return rest[1] ? { tool: "research_status", args: { job: rest[1] } } : { error: "Give the job id: tonoman research status <id>" };
  const request = rest.join(" ").trim();
  if (!request) return { error: 'Say what to research: tonoman research "<request>" [-a <agent>]' };
  return { tool: "research", args: { request, ...(agent ? { agent } : {}) } };
}

async function main() {
  const [verb, ...more] = process.argv.slice(2);
  const { flags, rest } = parse(more);
  const res = RESOURCE[rest[0]] ?? rest[0];
  const name = rest[1];
  const out = (t) => console.log(t);
  const c = flags.c ?? flags.contextbrain;
  const a = flags.a ?? flags.agent;
  switch (verb) {
    case "__await-login":
      return awaitLogin();
    case "login":
      return login(rest[0], flags.docs);
    case "logout":
      save({});
      return out("Signed out on this computer.");
    case "whoami": {
      const s = load();
      if (!s.tokens) return out(s.pending ? "The sign-in is not finished yet: finish it in the browser." : "Not signed in yet. Any command, or tonoman login, opens the sign-in in your browser.");
      const first = (await call("agents")).split("\n")[0];
      return out(`Signed in to ${s.api}\n${first}`);
    }
    case "get":
      if (res === "agents") return out(await call("agents"));
      if (res === "contextbrains") return out(await call("context_vaults"));
      if (res === "skills") return out(await call("agent_skills", { agent: a ?? name ?? fail("Name the agent: -a <agent>", 2) }));
      if (res === "pages") return out(await call("context_pages", { vault: await brainId(c ?? name) }));
      if (res === "page") return out(await call("context_read", { vault: await brainId(c), path: name ?? fail("Name the page: tonoman get page <path> -c <brain>", 2) }));
      if (res === "policies") return out(await call("policies"));
      break;
    case "add":
    case "create":
      if (res === "skills") return out(await call("agent_skill_add", { agent: a ?? fail("Name the agent: -a <agent>", 2), skill: name ?? fail("Name the skill", 2) }));
      break;
    case "delete":
    case "remove":
      if (res === "skills") return out(await call("agent_skill_remove", { agent: a ?? fail("Name the agent: -a <agent>", 2), skill: name ?? fail("Name the skill", 2) }));
      if (res === "page") return out(await call("context_delete_page", { vault: await brainId(c), path: name, based_on: flags["based-on"] ?? fail("Give --based-on <revision> (from tonoman get page)", 2) }));
      break;
    case "apply":
      if (res === "page") {
        const markdown = flags.file ? readFileSync(flags.file, "utf8") : await stdin();
        if (!markdown.trim()) fail("Give the page on stdin, or --file <path>", 2);
        const vault = await brainId(c);
        // A page already there is changed from the revision read now, unless one was given.
        let based = flags["based-on"];
        if (based === undefined) {
          // A page that is not there yet is a new page: its read answers "no such page", and that is not an error here.
          const was = await call("context_read", { vault, path: name }, true);
          based = /page revision \(based_on\): (\S+)/.exec(was ?? "")?.[1] ?? "";
        }
        return out(await call("context_write", { vault, path: name, markdown, based_on: based, ...(flags.message ? { message: flags.message } : {}) }));
      }
      break;
    case "research": {
      const c = researchCall(rest, a);
      if (c.error) fail(c.error, 2);
      return out(await call(c.tool, c.args));
    }
    case "try":
      if (res === "agents") return out(await call("try_agent", { agent: name, message: rest.slice(2).join(" ") || fail('Say what to send: tonoman try agent <agent> "<message>"', 2), ...(flags.conversation ? { conversation: flags.conversation } : {}) }));
      break;
    case "draft":
    case "publish":
      if (res === "policy") return out(await call(verb === "draft" ? "policy_draft" : "policy_publish", { policy: name, vault: await brainId(c), ...(flags.folder ? { folder: flags.folder } : {}) }));
      break;
    case "explain":
    case "docs":
      return out(await explain(rest));
    case "tools":
      return out(await tools());
    case "call": {
      const args = Object.fromEntries(Object.entries(flags).map(([k, v]) => [k.replace(/-/g, "_"), v]));
      return out(await call(rest[0], args));
    }
    case undefined:
    case "help":
    case "--help":
    case "-h":
      return out(HELP);
  }
  fail(`Unknown command: tonoman ${process.argv.slice(2).join(" ")}\n\n${HELP}`, 2);
}

// Run as a command; imported (by its tests), it only offers its pure parts.
if (process.argv[1] && fileURLToPath(import.meta.url) === (await import("node:fs")).realpathSync(process.argv[1])) main().catch((e) => fail(e.message ?? String(e)));
