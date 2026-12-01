// The recap's page and transcript are filed into the vault through Tonoman Cloud's turn vault routes (docs/v2/contract.md, "The recap in the vault"): one commit with both files, based on the
// revisions that were read, read again ONCE on a changed vault, and who may write is Cloud's answer. The worker runs no git. Against the fake of Cloud's vault routes.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { startFakeVault, type FakeVault } from "./fakevault";
import { createRecapVault, pickVault } from "./recapvault";
import { recapFilesFor } from "../../brains/skillpublish";
import { classOf } from "../../toolfailure";
import type { RecapFiling } from "../../brains/skillpublish";

let vault: FakeVault;
beforeEach(async () => {
  vault = await startFakeVault("v1");
});
afterEach(async () => {
  await vault.close();
});

const rec = (id: string, startTime = Date.parse("2026-09-18T15:00:00Z")) => ({ id, title: "Offsite planning", startTime, endTime: startTime + 30 * 60_000, duration: 30 * 60_000, stamp: "2026-09-18T1500" });
const recapOf = (summary: string) => ({ summary, highlights: ["Offsite on the 14th"], decisions: [], followups: [], meeting: "", route: "unclassified" }) as never;
const filing = (id = "R-1", extra: Partial<RecapFiling> = {}): RecapFiling => ({
  rec: rec(id),
  recap: recapOf("Planned the offsite."),
  transcript: "Ana: let us go on the 14th.",
  ...extra,
});
const make = (o: { token?: string; api?: string } = {}) => createRecapVault({ api: () => o.api ?? vault.url, token: () => o.token ?? "tt1.TOKEN" });
const named = { named: "v1" };

describe("the recap is filed into the vault through Cloud's routes", () => {
  it("one commit holds the page and the transcript, exactly as the v1 builder makes them, with the turn token as the credential", async () => {
    const out = await make().publish(named, filing());
    const want = recapFilesFor(filing());
    expect(out).toMatchObject({ published: true, path: want.page, route: want.route });
    expect(vault.commits).toHaveLength(1);
    expect(vault.commits[0]!.message).toBe("Meeting recap: Offsite planning (2026-09-18T1500)");
    expect(vault.commits[0]!.files.map((f) => ({ path: f.path, text: f.text }))).toEqual(want.files.map((f) => ({ path: f.path, text: f.content })));
    expect(vault.commits[0]!.files.every((f) => f.basedOn === undefined)).toBe(true); // new files: nothing to be based on
    expect(vault.seen.every((s) => s.auth === "Bearer tt1.TOKEN")).toBe(true);
  });

  it("the same recording again is 'already filed': nothing is committed", async () => {
    const v = make();
    await v.publish(named, filing());
    const again = await v.publish(named, filing());
    expect(again.published).toBe(false);
    expect(vault.commits).toHaveLength(1);
  });

  it("the same recording with a changed recap rewrites its page, based on the revision that was read", async () => {
    const v = make();
    await v.publish(named, filing());
    const pageRevision = vault.files[recapFilesFor(filing()).page]!.revision;
    const out = await v.publish(named, filing("R-1", { recap: recapOf("Changed my mind.") }));
    expect(out.published).toBe(true);
    expect(vault.commits).toHaveLength(2);
    expect(vault.commits[1]!.files.find((f) => f.path === recapFilesFor(filing()).page)!.basedOn).toBe(pageRevision);
  });

  it("another recording that holds the name is never overwritten: this one files beside it under its own key", async () => {
    const v = make();
    await v.publish(named, filing("R-1"));
    const other = await v.publish(named, filing("R-2", { rec: rec("R-2", Date.parse("2026-09-18T15:00:30Z")) }));
    const first = recapFilesFor(filing("R-1")).page;
    expect(other.published).toBe(true);
    expect(other.path).not.toBe(first);
    expect(vault.files[first]!.text).toContain("R-1");
    expect(Object.keys(vault.files).filter((p) => p.endsWith("Transcript.md"))).toHaveLength(2);
  });

  it("a vault that changed while it was being filed (409 revision_changed) is read and planned again ONCE, and then it is filed", async () => {
    vault.commitAnswerOnce = { status: 409, body: { error: "revision_changed" } };
    const out = await make().publish(named, filing());
    expect(out.published).toBe(true);
    expect(vault.commits).toHaveLength(1);
    expect(vault.seen.filter((s) => s.method === "POST")).toHaveLength(2);
  });

  it("a second 409 is a conflict: two attempts and no more, and nothing is written", async () => {
    vault.commitAnswer = { status: 409, body: { error: "revision_changed" } };
    const e = await make().publish(named, filing()).catch((x) => x);
    expect(classOf(e)).toBe("conflict");
    expect(vault.seen.filter((s) => s.method === "POST")).toHaveLength(2);
    expect(vault.commits).toHaveLength(0);
  });

  it("who may write is Cloud's answer: a vault that is read only, one that is not in the person's list, one not set up, and a write that Cloud refuses (403): nothing is written", async () => {
    vault.vaults[0]!.mode = "read";
    expect(classOf(await make().publish(named, filing()).catch((x) => x))).toBe("write_refused");
    vault.vaults[0]!.mode = "write";
    expect(classOf(await make().publish({ named: "not-mine" }, filing()).catch((x) => x))).toBe("write_refused");
    vault.vaults[0]!.state = "pending";
    expect(classOf(await make().publish(named, filing()).catch((x) => x))).toBe("not_connected");
    vault.vaults[0]!.state = "active";
    vault.commitAnswer = { status: 403, body: { error: "forbidden" } };
    expect(classOf(await make().publish(named, filing()).catch((x) => x))).toBe("write_refused");
    expect(vault.commits).toHaveLength(0);
  });

  it("a personal vault that is not created yet (state not_created, first write makes the repo) is written to: no file list is asked, the commit makes it; and it has nothing filed yet", async () => {
    vault.vaults[0]!.state = "not_created";
    const urls: string[] = [];
    const spy = ((u: string, init?: RequestInit) => (urls.push(String(u).replace(vault.url, "")), fetch(u, init))) as typeof fetch;
    const v = createRecapVault({ api: () => vault.url, token: () => "tt1.TOKEN", fetchFn: spy });
    expect((await v.unpublished(named, [rec("R-1")], 0)).map((r) => r.id)).toEqual(["R-1"]);
    expect(await v.publish(named, filing())).toMatchObject({ published: true });
    expect(vault.commits).toHaveLength(1);
    expect(urls.filter((u) => /\/files/.test(u))).toEqual([]);
  });

  it("Cloud that cannot be reached, or fails, is vault_unreachable; no turn token is not_connected", async () => {
    expect(classOf(await make({ api: "http://127.0.0.1:1" }).publish(named, filing()).catch((x) => x))).toBe("vault_unreachable");
    vault.commitAnswer = { status: 500, body: {} };
    expect(classOf(await make().publish(named, filing()).catch((x) => x))).toBe("vault_unreachable");
    expect(classOf(await make({ token: "" }).publish(named, filing()).catch((x) => x))).toBe("not_connected");
  });

  it("no file is kept on the worker: nothing but the vault's routes is called", async () => {
    await make().publish(named, filing());
    const paths = vault.seen.map((s) => s.method + " " + s.url.split("?")[0]);
    expect(paths.every((p) => p.startsWith("GET /v1/turn/vaults") || p === "POST /v1/turn/vaults/v1/commit")).toBe(true);
  });
});

describe("which vault the recap is filed into", () => {
  const vs = [
    { id: "a1", name: "Team notes", kind: "shared", mode: "write", own: false, state: "active" },
    { id: "p1", name: "Ana's brain", kind: "personal", mode: "write", own: true, state: "active" },
    { id: "p2", name: "Ben's brain", kind: "personal", mode: "write", own: false, state: "active" },
  ];
  it("the one the skill names (by id or by name), else the agent's second brain, else the person's own personal vault", () => {
    expect(pickVault(vs, { named: "Team notes" })?.id).toBe("a1");
    expect(pickVault(vs, { named: "team NOTES" })?.id).toBe("a1");
    expect(pickVault(vs, { named: "p2" })?.id).toBe("p2");
    expect(pickVault(vs, { secondbrainIds: ["zz", "a1"] })?.id).toBe("a1");
    expect(pickVault(vs, {})?.id).toBe("p1");
    expect(pickVault(vs, { named: "nobody" })).toBeUndefined(); // a name that is not reachable is not replaced by another vault
    expect(pickVault([vs[2]!], {})).toBeUndefined(); // someone else's personal vault is never the default
  });
});

describe("which recordings are not filed yet is asked of the vault (the poll must not find a filed recording again)", () => {
  it("a recording that was filed is not new; another one of the same minute is; one before the floor is left out", async () => {
    const v = make();
    await v.publish(named, filing("R-1"));
    const one = filing("R-1").rec;
    const same = rec("R-2", one.startTime + 30_000); // same minute, another recording
    const old = rec("R-0", Date.parse("2020-01-01T00:00:00Z"));
    const out = await v.unpublished(named, [one, same, old], Date.parse("2026-01-01T00:00:00Z"));
    expect(out.map((r) => r.id)).toEqual(["R-2"]);
  });
  it("a recap that was moved to another route or series folder still counts as filed (one or two levels down in the journal)", async () => {
    const journal = { path: "Journal", routes: [{ id: "clients" }, { id: "internal" }], fallback: "internal" } as never;
    const r = filing("R-1", { journal });
    const page = recapFilesFor(r).page;
    const moved = page.replace("/unclassified/", "/clients/Weekly/");
    vault.files[moved] = { text: "---" + String.fromCharCode(10) + "recording_id: R-1" + String.fromCharCode(10) + "---" + String.fromCharCode(10), revision: "x1" };
    expect((await make().unpublished(named, [r.rec], 0, journal)).map((x) => x.id)).toEqual([]);
  });
  it("a vault that cannot be read is an error, never 'nothing is filed' (that would transcribe every recording again)", async () => {
    vault.commitAnswer = null;
    expect(classOf(await make({ api: "http://127.0.0.1:1" }).unpublished(named, [rec("R-9")], 0).catch((x) => x))).toBe("vault_unreachable");
    expect(classOf(await make({ token: "" }).unpublished(named, [rec("R-9")], 0).catch((x) => x))).toBe("not_connected");
  });
});

describe("the failures that must not look like 'nothing is filed' or be retried", () => {
  const withFetch = (fn: (url: string, init?: RequestInit) => Promise<Response | undefined>) =>
    createRecapVault({ api: () => vault.url, token: () => "tt1.TOKEN", fetchFn: (async (url: string, init?: RequestInit) => (await fn(url, init)) ?? fetch(url, init)) as typeof fetch });
  const answer = (status: number) => new Response("{}", { status, headers: { "content-type": "application/json" } });

  it("unpublished: a page that cannot be read THROWS; it is never taken for 'not filed' (a poll that thinks nothing is filed refiles: money)", async () => {
    await make().publish(named, filing("R-1"));
    const page = recapFilesFor(filing("R-1")).page.split("/").map(encodeURIComponent).join("/");
    const v = withFetch(async (url) => (url.includes("/files/" + page) ? answer(500) : undefined));
    expect(classOf(await v.unpublished(named, [filing("R-1").rec], 0).catch((x) => x))).toBe("vault_unreachable");
    // and a page that comes back with a body that is not a file is the same
    const v2 = withFetch(async (url) => (url.includes("/files/" + page) ? new Response(JSON.stringify({ nope: 1 }), { status: 200, headers: { "content-type": "application/json" } }) : undefined));
    expect(classOf(await v2.unpublished(named, [filing("R-1").rec], 0).catch((x) => x))).toBe("vault_unreachable");
  });
  it("unpublished: no reachable vault throws: the list fails, the file list fails, no vault is the person's to use", async () => {
    const rec1 = [filing("R-1").rec];
    expect(classOf(await withFetch(async (url) => (url.endsWith("/v1/turn/vaults") ? answer(500) : undefined)).unpublished(named, rec1, 0).catch((x) => x))).toBe("vault_unreachable");
    expect(classOf(await withFetch(async (url) => (url.endsWith("/files") ? answer(502) : undefined)).unpublished(named, rec1, 0).catch((x) => x))).toBe("vault_unreachable");
    expect(classOf(await make().unpublished({ named: "not-mine" }, rec1, 0).catch((x) => x))).toBe("write_refused");
  });
  it("a 409 that is not `revision_changed` is NOT retried: one commit request, and nothing is written", async () => {
    vault.commitAnswer = { status: 409, body: { error: "file_exists" } };
    const e = await make().publish(named, filing()).catch((x) => x);
    expect(e).toBeInstanceOf(Error);
    expect(vault.seen.filter((s) => s.method === "POST")).toHaveLength(1);
    expect(vault.commits).toHaveLength(0);
  });
});

describe("the log says WHICH choice failed (the message is for the worker's log; the agent hears the class sentence)", () => {
  it("the vault the skill names is not in the list; the agent's second brain is chosen but read only; the person has no vault of their own", async () => {
    expect(String((await make().publish({ named: "nope" }, filing()).catch((x) => x)).message)).toBe("the vault the skill names is not in this person's vault list");
    vault.vaults[0]!.mode = "read";
    expect(String((await make().publish({ secondbrainIds: ["v1"] }, filing()).catch((x) => x)).message)).toBe("the agent's second brain is chosen, but this person may not write to it (mode read)");
    vault.vaults[0]!.mode = "write";
    expect(String((await make().publish({}, filing()).catch((x) => x)).message)).toBe("the person's own vault is not in this person's vault list");
    expect(String((await make().unpublished({ named: "nope" }, [rec("R-9")], 0).catch((x) => x)).message)).toBe("the vault the skill names is not in this person's vault list");
  });
});

