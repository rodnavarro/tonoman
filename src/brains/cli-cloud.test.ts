// `tonoman` in a v2 turn: with TONOMAN_API_URL and TONOMAN_TOKEN (the turn token) it reads the vaults from Tonoman Cloud's API, with the same text the
// v1 broker printed. With neither it uses the local broker, as before. Run as the real script, against a fake Cloud.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { execFile } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { cliSource } from "./cli";

const TOKEN = "tt1.eyJ2IjoxfQ.c2lnbmF0dXJl";
let tmp: string;
let cliPath: string;
let cloud: Server;
let api = "";
let seen: { method: string; url: string; auth: string; body: string }[] = [];
let answers: Record<string, { status?: number; body: unknown }> = {};

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "cli-cloud-"));
  cliPath = path.join(tmp, "tonoman.cjs");
  writeFileSync(cliPath, cliSource);
  cloud = createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => {
      seen.push({ method: req.method ?? "", url: req.url ?? "", auth: String(req.headers.authorization), body: b });
      const a = answers[`${req.method} ${(req.url ?? "").split("?")[0]}`];
      if (!a) return (res.writeHead(404, { "content-type": "application/json" }), res.end(JSON.stringify({ error: "not_found", message: "no such route" })));
      res.writeHead(a.status ?? 200, { "content-type": "application/json" });
      res.end(JSON.stringify(a.body));
    });
  });
  await new Promise<void>((r) => cloud.listen(0, "127.0.0.1", r));
  api = `http://127.0.0.1:${(cloud.address() as AddressInfo).port}`;
});
afterAll(() => {
  cloud.closeAllConnections();
  cloud.close();
  rmSync(tmp, { recursive: true, force: true });
});
beforeEach(() => {
  seen = [];
  answers = {
    "GET /v1/turn/vaults": { body: { vaults: [{ id: "v-ana", name: "Ana's vault", mode: "write", home: true, index: "# Ana\nhello" }, { id: "v-team", name: "Team", mode: "read", home: false }] } },
  };
});

const tonoman = (env: Record<string, string>, ...args: string[]) =>
  new Promise<{ code: number; out: string }>((resolve) => {
    const c = execFile(process.execPath, [cliPath, ...args], { env: { PATH: "", ...env }, timeout: 20_000 }, (err, so, se) => resolve({ code: err ? Number((err as { code?: number }).code ?? 1) : 0, out: `${so}${se}` }));
    c.stdin?.on("error", () => {}); // a command that has already exited does not take the input: not an error of the test
    c.stdin?.end("");
  });
const tonomanIn = (env: Record<string, string>, stdin: string, ...args: string[]) =>
  new Promise<{ code: number; out: string }>((resolve) => {
    const c = execFile(process.execPath, [cliPath, ...args], { env: { PATH: "", ...env }, timeout: 20_000 }, (err, so, se) => resolve({ code: err ? Number((err as { code?: number }).code ?? 1) : 0, out: `${so}${se}` }));
    c.stdin?.on("error", () => {}); // a command that has already exited does not take the input: not an error of the test
    c.stdin?.end(stdin);
  });
const turn = { TONOMAN_API_URL: "", TONOMAN_TOKEN: TOKEN };
const run = (...args: string[]) => tonoman({ ...turn, TONOMAN_API_URL: api }, ...args);

describe("vault list", () => {
  it("asks Cloud with the turn token, and prints each vault with its id, its mode, and the start of its index", async () => {
    const r = await run("vault", "list");
    expect(r.code).toBe(0);
    expect(seen).toEqual([{ method: "GET", url: "/v1/turn/vaults", auth: `Bearer ${TOKEN}`, body: "" }]);
    expect(r.out).toContain("## Ana's vault (write)");
    expect(r.out).toContain("id: v-ana");
    expect(r.out).toContain("index.md (start):\n# Ana\nhello");
    expect(r.out).toContain("## Team (read)");
    expect(r.out).toContain("id: v-team");
  });
  it("says so when the person reaches no vault", async () => {
    answers["GET /v1/turn/vaults"] = { body: { vaults: [] } };
    expect((await run("vault", "list")).out).toContain("This person reaches no context vaults.");
  });
  it("the old name `brain` works the same", async () => {
    expect((await run("brain", "list")).out).toBe((await run("vault", "list")).out);
  });
});

describe("vault pages", () => {
  beforeEach(() => {
    answers["GET /v1/turn/vaults/v-ana/pages"] = { body: { total: 3, pages: [{ path: "notes/b.md", changedAt: "2026-11-30T10:00:00Z" }, { path: "a.md", changedAt: "2026-11-29T09:00:00Z" }] } };
  });
  it("lists pages newest first, by the vault's name or its id, and says how many there are", async () => {
    for (const v of ["Ana's vault", "ana's vault", "v-ana"]) {
      seen = [];
      const r = await run("vault", "pages", "--vault", v);
      expect(r.code, v).toBe(0);
      expect(r.out, v).toContain("## Ana's vault (3 pages, newest change first)\n2026-11-30 notes/b.md\n2026-11-29 a.md");
      expect(r.out, v).toContain("…and 1 more; name a folder to narrow it.");
      expect(seen.map((s) => s.url), v).toEqual(["/v1/turn/vaults", "/v1/turn/vaults/v-ana/pages"]);
    }
  });
  it("passes a folder, and names it in the heading", async () => {
    answers["GET /v1/turn/vaults/v-ana/pages"] = { body: { pages: [{ path: "notes/b.md", changedAt: "2026-11-30T10:00:00Z" }] } };
    const r = await run("vault", "pages", "--vault", "v-ana", "--folder", "notes");
    expect(seen.at(-1)!.url).toBe("/v1/turn/vaults/v-ana/pages?folder=notes");
    expect(r.out).toContain("## Ana's vault — notes (1 pages, newest change first)");
  });
  it("says so when there are none", async () => {
    answers["GET /v1/turn/vaults/v-ana/pages"] = { body: { pages: [] } };
    expect((await run("vault", "pages", "--vault", "v-ana")).out).toContain("No pages in Ana's vault.");
  });
  it("a vault that is not within reach is said, and exits with an error", async () => {
    const r = await run("vault", "pages", "--vault", "nowhere");
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('No vault called "nowhere" is within reach.');
  });
});

describe("vault search", () => {
  it("searches one vault by its id, with the query encoded, and prints path:line: text", async () => {
    answers["GET /v1/turn/vaults/v-ana/search"] = { body: { hits: [{ path: "a.md", line: 3, text: "the ask & the answer" }] } };
    const r = await run("vault", "search", "--query", "ask answer", "--vault", "v-ana");
    expect(seen.at(-1)!.url).toBe("/v1/turn/vaults/v-ana/search?q=ask%20answer");
    expect(r.out).toContain("## Ana's vault\na.md:3: the ask & the answer");
  });
  it("without --vault, searches all the vaults the person reaches and groups the hits by vault", async () => {
    answers["GET /v1/turn/search"] = { body: { hits: [{ vault: "v-ana", path: "a.md", line: 1, text: "x" }, { vault: "v-team", path: "t.md", line: 2, text: "y" }, { vault: "v-ana", path: "b.md", line: 9, text: "z" }] } };
    const r = await run("vault", "search", "--query", "x");
    expect(r.out).toBe("## Ana's vault\na.md:1: x\nb.md:9: z\n\n## Team\nt.md:2: y\n");
  });
  it("says so when nothing is found, and asks for a query", async () => {
    answers["GET /v1/turn/search"] = { body: { hits: [] } };
    expect((await run("vault", "search", "--query", "zzz")).out).toContain('Nothing found for "zzz".');
    const none = await run("vault", "search");
    expect(none.code).not.toBe(0);
    expect(none.out).toContain("query is required");
  });
});

describe("vault read", () => {
  it("prints the revision (to pass back when editing), then the page", async () => {
    answers["GET /v1/turn/vaults/v-ana/pages/notes/b.md"] = { body: { path: "notes/b.md", markdown: "# B\n\ntext", revision: "abc123" } };
    const r = await run("vault", "read", "--vault", "Ana's vault", "--path", "notes/b.md");
    expect(r.out).toBe("revision: abc123\n\n# B\n\ntext\n");
  });
  it("encodes each part of the path, and refuses a path that climbs", async () => {
    answers["GET /v1/turn/vaults/v-ana/pages/my%20notes/b%23.md"] = { body: { markdown: "x", revision: "r" } };
    expect((await run("vault", "read", "--vault", "v-ana", "--path", "my notes/b#.md")).out).toContain("revision: r");
    for (const bad of ["../x.md", "a/../../x", "/etc/passwd", "a//b", "a/./b"]) {
      seen = [];
      const r = await run("vault", "read", "--vault", "v-ana", "--path", bad);
      expect(r.code, bad).not.toBe(0);
      expect(seen.some((s) => s.url.includes("/pages/")), bad).toBe(false);
    }
  });
  it("a page that is not there is said", async () => {
    answers["GET /v1/turn/vaults/v-ana/pages/nope.md"] = { status: 404, body: { error: "not_found", message: "There is no page \"nope.md\" in Ana's vault." } };
    const r = await run("vault", "read", "--vault", "v-ana", "--path", "nope.md");
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('There is no page "nope.md" in Ana\'s vault.');
  });
  it("needs a vault and a path", async () => {
    expect((await run("vault", "read", "--path", "a.md")).code).not.toBe(0);
    expect((await run("vault", "read", "--vault", "v-ana")).code).not.toBe(0);
  });
});

describe("errors and the token", () => {
  it("a refused token exits with 4 and says the access ended; the token is not printed", async () => {
    answers["GET /v1/turn/vaults"] = { status: 401, body: { error: "bad_token", message: "this turn's access has ended" } };
    const r = await run("vault", "list");
    expect(r.code).toBe(4);
    expect(r.out).toContain("this turn's access has ended");
    expect(r.out).not.toContain(TOKEN);
  });
  it("Cloud that cannot be reached is said plainly, with no token and no address in the text", async () => {
    const r = await tonoman({ TONOMAN_API_URL: "http://127.0.0.1:1", TONOMAN_TOKEN: TOKEN }, "vault", "list");
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("could not be reached");
    expect(r.out).not.toContain(TOKEN);
  });
  it("a bad address or token in the environment is refused before any call", async () => {
    for (const env of [{ TONOMAN_API_URL: "file:///etc", TONOMAN_TOKEN: TOKEN }, { TONOMAN_API_URL: api, TONOMAN_TOKEN: "not a token" }]) {
      seen = [];
      const r = await tonoman(env, "vault", "list");
      expect(r.code).not.toBe(0);
      expect(seen).toHaveLength(0);
    }
  });
  it("an answer in the wrong shape is an error, not a crash with a stack trace", async () => {
    answers["GET /v1/turn/vaults"] = { body: "nonsense" };
    const r = await run("vault", "list");
    expect(r.code).not.toBe(0);
    expect(r.out).not.toMatch(/at .*\.cjs|TypeError/);
  });
  it("the output is bounded as before", async () => {
    answers["GET /v1/turn/vaults/v-ana/pages/big.md"] = { body: { markdown: "x".repeat(20_000), revision: "r" } };
    const r = await run("vault", "read", "--vault", "v-ana", "--path", "big.md");
    expect(r.out.length).toBeLessThan(7000);
    expect(r.out).toContain("more characters not shown");
  });
});

describe("what is not on Cloud yet, and what did not change", () => {
  it("with no token the local broker is used, as before: `not connected` without one", async () => {
    const r = await tonoman({}, "vault", "list");
    expect(r.code).toBe(4);
    expect(r.out).toContain("not connected");
  });
  it("--help is the same with or without a token", async () => {
    expect((await run("vault", "--help")).out).toBe((await tonoman({}, "vault", "--help")).out);
  });
});

describe("the shapes the hub's routes really answer (cloud PR #424)", () => {
  beforeEach(() => {
    answers["GET /v1/turn/vaults"] = { body: { vaults: [{ id: "v-ana", name: "Ana's vault", kind: "personal", mode: "write", own: true, state: "active", home: true }, { id: "v-team", name: "Team", kind: "shared", mode: "read", own: false, state: "active", home: false }] } };
  });
  it("a vault with no `index` is listed with its name, mode and id", async () => {
    const r = await run("vault", "list");
    expect(r.out).toBe("## Ana's vault (write)\nid: v-ana\n\n## Team (read)\nid: v-team\n");
  });
  it("pages with no `total`: the count is what came; when 40 came, the output says it may be the newest 40 only", async () => {
    const forty = Array.from({ length: 40 }, (_, i) => ({ path: `p${i}.md`, title: "t", changedAt: "2026-11-30T10:00:00Z" }));
    answers["GET /v1/turn/vaults/v-ana/pages"] = { body: { pages: forty } };
    const r = await run("vault", "pages", "--vault", "v-ana");
    expect(r.out).toContain("## Ana's vault (40 pages, newest change first)");
    expect(r.out).toContain("These are the newest 40; name a folder to see others.");
    answers["GET /v1/turn/vaults/v-ana/pages"] = { body: { pages: forty.slice(0, 3) } };
    expect((await run("vault", "pages", "--vault", "v-ana")).out).not.toContain("newest 40");
  });
  it("a page with no commit date yet (changedAt null) is listed without a day, not as `null`", async () => {
    answers["GET /v1/turn/vaults/v-ana/pages"] = { body: { pages: [{ path: "new.md", title: "New", changedAt: null }] } };
    const r = await run("vault", "pages", "--vault", "v-ana");
    expect(r.out).toContain("\nnew.md");
    expect(r.out).not.toContain("null");
  });
  it("a hit with line 0 (a title-only hit) is `path: text`, with no `:0:`", async () => {
    answers["GET /v1/turn/vaults/v-ana/search"] = { body: { hits: [{ path: "a.md", line: 0, text: "A title" }, { path: "b.md", line: 4, text: "a line" }] } };
    const r = await run("vault", "search", "--query", "x", "--vault", "v-ana");
    expect(r.out).toContain("a.md: A title");
    expect(r.out).not.toContain(":0:");
    expect(r.out).toContain("b.md:4: a line");
  });
  it("a search of all vaults names the vault by `vaultName` of the hit, and says which could not be searched (`notSearched`)", async () => {
    answers["GET /v1/turn/search"] = { body: { hits: [{ vault: "v-ana", vaultName: "Ana's vault", path: "a.md", line: 1, text: "x" }, { vault: "v-gone", vaultName: "Gone vault", path: "g.md", line: 2, text: "y" }], notSearched: ["Team", "Old"] } };
    const r = await run("vault", "search", "--query", "x");
    expect(r.out).toContain("## Ana's vault\na.md:1: x");
    expect(r.out).toContain("## Gone vault\ng.md:2: y"); // a vault that is not in the list still gets its name
    expect(r.out).toContain("Could not search Team, Old just now — say so rather than guessing.");
  });
  it("nothing found, with some vaults not searched, says both", async () => {
    answers["GET /v1/turn/search"] = { body: { hits: [], notSearched: ["Team"] } };
    const r = await run("vault", "search", "--query", "zzz");
    expect(r.out).toContain('Nothing found for "zzz".');
    expect(r.out).toContain("Could not search Team just now");
  });
  it("the hub's errors `{error, message}` print the message; an `unavailable` vault is said, not a stack trace", async () => {
    answers["GET /v1/turn/vaults/v-ana/pages"] = { status: 502, body: { error: "unavailable", message: "Ana's vault cannot be opened just now." } };
    const r = await run("vault", "pages", "--vault", "v-ana");
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("Ana's vault cannot be opened just now.");
  });
});

describe("writing to a vault from a v2 turn (hub V3: PUT and DELETE of a page, cloud PR #424)", () => {
  const PAGE = "GET /v1/turn/vaults/v-ana/pages/notes/a.md";
  const PUT = "PUT /v1/turn/vaults/v-ana/pages/notes/a.md";
  const writes = () => seen.filter((s) => s.method !== "GET");
  const runIn = (stdin: string, ...args: string[]) => tonomanIn({ ...turn, TONOMAN_API_URL: api }, stdin, ...args);

  it("write sends the page, the revision it was read at and the note; it prints the new revision", async () => {
    answers[PUT] = { body: { path: "notes/a.md", revision: "r2" } };
    const r = await runIn("# New\nbody\n", "vault", "write", "--vault", "Ana's vault", "--path", "notes/a.md", "--note", "Fix the title\nsecond line", "--revision", "r1");
    expect(r.code).toBe(0);
    expect(r.out).toContain("Saved notes/a.md");
    expect(r.out).toContain("revision: r2");
    expect(writes()).toHaveLength(1);
    expect(writes()[0]).toMatchObject({ method: "PUT", url: "/v1/turn/vaults/v-ana/pages/notes/a.md", auth: `Bearer ${TOKEN}` });
    expect(JSON.parse(writes()[0].body)).toEqual({ markdown: "# New\nbody\n", basedOn: "r1", message: "Fix the title" }); // one line of the note
  });
  it("a saved page says where it is on the web: its Hub page and its file on the git host, when Cloud gives them", async () => {
    answers[PUT] = { body: { path: "notes/a.md", revision: "r2", hubUrl: "https://hub.example/acme/context/v-ana?path=notes%2Fa.md", gitUrl: "https://git.example/acme/brain/blob/r2/notes/a.md" } };
    const r = await runIn("# New\n", "vault", "write", "--vault", "v-ana", "--path", "notes/a.md", "--note", "x");
    expect(r.out).toContain("hub: https://hub.example/acme/context/v-ana?path=notes%2Fa.md");
    expect(r.out).toContain("git: https://git.example/acme/brain/blob/r2/notes/a.md");
    answers[PUT] = { body: { path: "notes/a.md", revision: "r3" } };
    expect((await runIn("# New\n", "vault", "write", "--vault", "v-ana", "--path", "notes/a.md", "--note", "x")).out).not.toContain("hub:");
  });
  it("vault research prints the filing rules, and asks Cloud for nothing", async () => {
    const before = seen.length;
    const r = await runIn("", "vault", "research");
    expect(r.code).toBe(0);
    expect(r.out).toContain("section page");
    expect(r.out).toContain("Internal note: <source> material, not for public use.");
    expect(r.out).toContain("ask ONE question");
    expect(r.out).toContain("marked internal");
    expect(r.out).not.toContain("Never save it");
    expect(seen.length).toBe(before);
  });
  it("a new page has no revision: basedOn is not sent; --content works as well as standard input", async () => {
    answers[PUT] = { body: { path: "notes/a.md", revision: "r1" } };
    const r = await runIn("", "vault", "write", "--vault", "v-ana", "--path", "notes/a.md", "--content", "hello");
    expect(r.code).toBe(0);
    expect(JSON.parse(writes()[0].body)).toEqual({ markdown: "hello" });
  });
  it("the page may come from a file the agent wrote: --content-file", async () => {
    const f = path.join(tmp, "page.md");
    writeFileSync(f, "from a file\n");
    answers[PUT] = { body: { path: "notes/a.md", revision: "r1" } };
    expect((await runIn("", "vault", "write", "--vault", "v-ana", "--path", "notes/a.md", "--content-file", f)).code).toBe(0);
    expect(JSON.parse(writes()[0].body).markdown).toBe("from a file\n");
  });
  it("a vault that is read only for the person is refused here, with nothing sent; an empty page is not written", async () => {
    const ro = await runIn("x", "vault", "write", "--vault", "Team", "--path", "notes/a.md");
    expect(ro.code).toBe(1);
    expect(ro.out).toContain("read only");
    expect(ro.out).toContain("Nothing was changed");
    const empty = await runIn("", "vault", "write", "--vault", "v-ana", "--path", "notes/a.md");
    expect(empty.code).toBe(2);
    expect(writes()).toHaveLength(0);
  });
  it("a path that is not inside the vault is refused before any call", async () => {
    for (const p of ["../a.md", "/a.md", "a/../b.md", "a" + String.fromCharCode(92) + "b.md"]) {
      const r = await runIn("x", "vault", "write", "--vault", "v-ana", "--path", p);
      expect(r.code, p).toBe(2);
    }
    expect(writes()).toHaveLength(0);
  });
  it("a path with a .git part is refused before any call, in any case; .github is only a name", async () => {
    for (const p of [".git/config.md", "a/.git/x.md", ".GIT/a.md", "a/.Git/b.md", "a/b/.git"]) {
      const r = await runIn("x", "vault", "write", "--vault", "v-ana", "--path", p);
      expect(r.code, p).toBe(2);
      expect(r.out, p).toContain("path");
    }
    expect(writes()).toHaveLength(0);
    answers["PUT /v1/turn/vaults/v-ana/pages/.github/a.md"] = { body: { path: ".github/a.md", revision: "r1" } };
    expect((await runIn("x", "vault", "write", "--vault", "v-ana", "--path", ".github/a.md")).code).toBe(0);
  });
  it("a page over 2 MB (bytes, not characters) is refused before it is sent, from stdin and from --content-file; exactly 2 MB goes", async () => {
    const MB2 = 2 * 1024 * 1024;
    answers[PUT] = { body: { path: "notes/a.md", revision: "r1" } };
    const big = await runIn("a".repeat(MB2 + 1), "vault", "write", "--vault", "v-ana", "--path", "notes/a.md");
    expect(big.code).toBe(2);
    expect(big.out).toContain("2 MB");
    expect(big.out).toContain("Nothing was sent");
    // a stream much larger than the cap: the command stops at the cap, it does not need to read it all
    expect((await runIn("b".repeat(20 * 1024 * 1024), "vault", "write", "--vault", "v-ana", "--path", "notes/a.md")).code).toBe(2);
    // two bytes a character: under 2 million characters, over 2 MB
    expect((await runIn("é".repeat(1_100_000), "vault", "write", "--vault", "v-ana", "--path", "notes/a.md")).code).toBe(2);
    const f = path.join(tmp, "big.md");
    writeFileSync(f, "c".repeat(MB2 + 1));
    const viaFile = await runIn("", "vault", "write", "--vault", "v-ana", "--path", "notes/a.md", "--content-file", f);
    expect(viaFile.code).toBe(2);
    expect(viaFile.out).toContain("2 MB");
    expect(writes()).toHaveLength(0);
    // exactly the limit is a page
    expect((await runIn("d".repeat(MB2), "vault", "write", "--vault", "v-ana", "--path", "notes/a.md")).code).toBe(0);
    expect(JSON.parse(writes()[0].body).markdown.length).toBe(MB2);
  });
  it("the page changed since it was read (409 revision_changed): it says to read again, gives the new revision, and does not say it saved", async () => {
    answers[PUT] = { status: 409, body: { error: "revision_changed", message: "The page changed since you read it.", revision: "r9" } };
    const r = await runIn("x", "vault", "write", "--vault", "v-ana", "--path", "notes/a.md", "--revision", "r1");
    expect(r.code).toBe(1);
    expect(r.out).toContain("The page changed since you read it.");
    expect(r.out).toContain("r9");
    expect(r.out).not.toContain("Saved");
  });
  it("Cloud's other refusals are said as Cloud words them: read_only 403, too_large 413, unavailable 502 (not saved)", async () => {
    for (const [status, error, message] of [[403, "read_only", "this vault is read only for you"], [413, "too_large", "a page is at most 2 MB"], [502, "unavailable", "Not saved: the vault could not be pushed"]] as const) {
      answers[PUT] = { status, body: { error, message } };
      const r = await runIn("x", "vault", "write", "--vault", "v-ana", "--path", "notes/a.md");
      expect(r.code, error).toBe(1);
      expect(r.out, error).toContain(message);
      expect(r.out, error).not.toContain("Saved");
    }
  });
  it("a refused token is exit 4, and the token is not printed", async () => {
    answers[PUT] = { status: 401, body: { error: "bad_token", message: "this turn's access has ended" } };
    const r = await runIn("x", "vault", "write", "--vault", "v-ana", "--path", "notes/a.md");
    expect(r.code).toBe(4);
    expect(r.out).not.toContain(TOKEN);
  });

  it("edit reads the page, changes the ONE place, and writes it back based on the revision it read", async () => {
    answers[PAGE] = { body: { path: "notes/a.md", markdown: "one\ntwo\nthree\n", revision: "r1" } };
    answers[PUT] = { body: { path: "notes/a.md", revision: "r2" } };
    const r = await run("vault", "edit", "--vault", "v-ana", "--path", "notes/a.md", "--find", "two", "--replace", "2", "--note", "Number two");
    expect(r.code).toBe(0);
    expect(r.out).toContain("Edited notes/a.md");
    expect(r.out).toContain("revision: r2");
    expect(JSON.parse(writes()[0].body)).toEqual({ markdown: "one\n2\nthree\n", basedOn: "r1", message: "Number two" });
  });
  it("edit --after adds words after the found ones, and leaves the rest as it was", async () => {
    answers[PAGE] = { body: { markdown: "a\nTotal: 5\nb\n", revision: "r1" } };
    answers[PUT] = { body: { path: "notes/a.md", revision: "r2" } };
    expect((await run("vault", "edit", "--vault", "v-ana", "--path", "notes/a.md", "--find", "Total: 5", "--after", " (checked)")).code).toBe(0);
    expect(JSON.parse(writes()[0].body).markdown).toBe("a\nTotal: 5 (checked)\nb\n");
  });
  it("edit: words not found, found twice, nothing to change, or no --replace/--after: said, and nothing is written", async () => {
    answers[PAGE] = { body: { markdown: "x y x\n", revision: "r1" } };
    const none = await run("vault", "edit", "--vault", "v-ana", "--path", "notes/a.md", "--find", "zzz", "--replace", "q");
    expect(none.code).toBe(1);
    expect(none.out).toContain("not in notes/a.md");
    const many = await run("vault", "edit", "--vault", "v-ana", "--path", "notes/a.md", "--find", "x", "--replace", "q");
    expect(many.code).toBe(1);
    expect(many.out).toContain("2 times");
    expect((await run("vault", "edit", "--vault", "v-ana", "--path", "notes/a.md", "--find", "y", "--replace", "y")).code).toBe(2);
    expect((await run("vault", "edit", "--vault", "v-ana", "--path", "notes/a.md", "--find", "y")).code).toBe(2);
    expect((await run("vault", "edit", "--vault", "v-ana", "--path", "notes/a.md", "--find", "y", "--replace", "a", "--after", "b")).code).toBe(2);
    expect(writes()).toHaveLength(0);
  });
  it("edit: when the page changed between the read and the write it reads again once and tries the same change once more; a second clash is said, with no third try", async () => {
    answers[PAGE] = { body: { markdown: "one two\n", revision: "r1" } };
    answers[PUT] = { status: 409, body: { error: "revision_changed", message: "The page changed since you read it.", revision: "r2" } };
    const r = await run("vault", "edit", "--vault", "v-ana", "--path", "notes/a.md", "--find", "two", "--replace", "2");
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("The page changed since you read it.");
    expect(seen.filter((s) => s.method === "GET" && s.url.endsWith("a.md"))).toHaveLength(2); // read, then read again
    expect(writes()).toHaveLength(2);
    expect(r.out).not.toContain("Edited");
  });
  it("edit in a read only vault: refused here, nothing read or sent", async () => {
    const r = await run("vault", "edit", "--vault", "Team", "--path", "notes/a.md", "--find", "a", "--replace", "b");
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("read only");
    expect(seen.filter((s) => s.url !== "/v1/turn/vaults")).toHaveLength(0);
  });
});
