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
    c.stdin?.end("");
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
  it("edit and write say that writing from this turn is not available yet, and call nothing", async () => {
    for (const cmd of ["edit", "write"]) {
      seen = [];
      const r = await run("vault", cmd, "--vault", "v-ana", "--path", "a.md");
      expect(r.code, cmd).not.toBe(0);
      expect(r.out, cmd).toMatch(/not available yet/);
      expect(seen.filter((s) => s.method !== "GET"), cmd).toHaveLength(0);
    }
  });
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
