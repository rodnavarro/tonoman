import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createLoginSync, LOGIN_FILE, type LoginStore } from "./loginsync";
import { claudeSeat, loginOf, signInLogin } from "./runtime";

const LOGIN = '{"claudeAiOauth":{"accessToken":"secret-access-1","refreshToken":"secret-refresh-1"}}';
const REFRESHED = '{"claudeAiOauth":{"accessToken":"secret-access-2","refreshToken":"secret-refresh-2"}}';

let root: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "loginsync-"));
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

/** Cloud as the worker sees it through runtime-api: a map, and a count of writes. */
function fakeStore(start: Record<string, string> = {}): LoginStore & { kept: Map<string, string>; puts: number } {
  const kept = new Map(Object.entries(start));
  const s = {
    kept,
    puts: 0,
    async getLogin(agent: string, person?: string) {
      return kept.get(`${agent}:${person ?? ""}`) ?? null;
    },
    async putLogin(agent: string, person: string | undefined, value: string) {
      s.puts++;
      kept.set(`${agent}:${person ?? ""}`, value);
      return true;
    },
  };
  return s;
}

describe("an agent's Claude login survives the pod (loginsync)", () => {
  const home = (agent: string, person?: string) => path.join(root, "agents", agent, ...(person ? ["users", person] : []));
  const file = (agent: string, person?: string) => path.join(home(agent, person), LOGIN_FILE);
  const lines: string[] = [];
  const log = (l: string) => lines.push(l);

  it("a new pod (no file) gets the login back from Cloud, mode 600, folder 700", async () => {
    const store = fakeStore({ "a1:": LOGIN });
    await createLoginSync({ store, home, log }).restore("a1");
    expect(await fs.readFile(file("a1"), "utf8")).toBe(LOGIN);
    if (process.platform !== "win32") {
      expect((await fs.stat(file("a1"))).mode & 0o777).toBe(0o600);
      expect((await fs.stat(home("a1"))).mode & 0o777).toBe(0o700);
    }
    expect((await fs.readdir(home("a1"))).filter((f) => f.includes("restore"))).toEqual([]); // no half-written file left behind
  });

  it("a file that is there is never overwritten by Cloud's copy, and nothing is asked", async () => {
    await fs.mkdir(home("a1"), { recursive: true });
    await fs.writeFile(file("a1"), REFRESHED);
    const store = fakeStore({ "a1:": LOGIN });
    await createLoginSync({ store, home, log }).restore("a1");
    expect(await fs.readFile(file("a1"), "utf8")).toBe(REFRESHED);
  });

  it("no login anywhere: nothing is written", async () => {
    await createLoginSync({ store: fakeStore(), home, log }).restore("a1");
    await expect(fs.access(file("a1"))).rejects.toThrow();
  });

  it("after a sign-in the file is kept in Cloud; a turn that changed nothing writes nothing; a refresh is kept again", async () => {
    const store = fakeStore();
    const sync = createLoginSync({ store, home, log });
    await fs.mkdir(home("a1"), { recursive: true });
    await fs.writeFile(file("a1"), LOGIN);
    await sync.save("a1");
    expect(store.kept.get("a1:")).toBe(LOGIN);
    await sync.save("a1");
    expect(store.puts).toBe(1);
    await fs.writeFile(file("a1"), REFRESHED); // Claude Code refreshed the token during a turn
    await sync.save("a1");
    expect(store.kept.get("a1:")).toBe(REFRESHED);
    expect(store.puts).toBe(2);
  });

  it("at start, a login made before this existed moves into Cloud once (Cloud had none), with no new sign-in", async () => {
    const store = fakeStore();
    await fs.mkdir(home("a1"), { recursive: true });
    await fs.writeFile(file("a1"), LOGIN);
    await createLoginSync({ store, home, log }).adopt("a1");
    expect(store.kept.get("a1:")).toBe(LOGIN);
    expect(store.puts).toBe(1);
  });

  it("at start, the same file as Cloud's is not written again; a newer local one is", async () => {
    const same = fakeStore({ "a1:": LOGIN });
    await fs.mkdir(home("a1"), { recursive: true });
    await fs.writeFile(file("a1"), LOGIN);
    await createLoginSync({ store: same, home, log }).adopt("a1");
    expect(same.puts).toBe(0);
    await fs.writeFile(file("a1"), REFRESHED);
    const older = fakeStore({ "a1:": LOGIN });
    await createLoginSync({ store: older, home, log }).adopt("a1");
    expect(older.kept.get("a1:")).toBe(REFRESHED);
  });

  it("at start with no file, the login comes back from Cloud", async () => {
    const store = fakeStore({ "a1:": LOGIN });
    await createLoginSync({ store, home, log }).adopt("a1");
    expect(await fs.readFile(file("a1"), "utf8")).toBe(LOGIN);
  });

  it("a person's own login is kept and restored as that person's, apart from the agent's", async () => {
    const store = fakeStore({ "a1:u1": LOGIN });
    const sync = createLoginSync({ store, home, log });
    await sync.restore("a1", "u1");
    expect(await fs.readFile(file("a1", "u1"), "utf8")).toBe(LOGIN);
    await expect(fs.access(file("a1"))).rejects.toThrow();
  });

  it("no value is ever in a log line", () => {
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) expect(l).not.toMatch(/secret-|accessToken|refreshToken/);
  });
});

describe("a sign-in and the turns after it use the same login", () => {
  it("a sign-in for a person named like a Teams id is kept under the cleaned person, the one the turns read and the server accepts", async () => {
    const owner = "29:abc";
    const l = signInLogin("a1", owner);
    expect(l).toEqual({ agent: "a1", person: "29abc" });
    expect(l.person).toMatch(/^[A-Za-z0-9_-]{1,128}$/); // the server's PERSON rule
    expect(loginOf({ inference_mode: "per_user" }, "a1", owner)).toEqual(l);

    // The file the sign-in wrote (configHomeFor cleans the same way) is the one that is kept, under that person's ref.
    const store = fakeStore();
    const home = (agent: string, person?: string) => path.join(root, "agents", agent, ...(person ? ["users", person.replace(/[^A-Za-z0-9_-]/g, "")] : []));
    await fs.mkdir(home("a1", owner), { recursive: true });
    await fs.writeFile(path.join(home("a1", owner), LOGIN_FILE), LOGIN);
    await createLoginSync({ store, home }).save(l.agent, l.person);
    expect(store.kept.get("a1:29abc")).toBe(LOGIN);
  });

  it("a sign-in with no person is the agent's one login", () => {
    expect(signInLogin("a1")).toEqual({ agent: "a1" });
    expect(signInLogin("a1", "::")).toEqual({ agent: "a1" });
  });
});

describe("which login a turn answers on", () => {
  it("only an agent on the seat route with the Claude harness has one", () => {
    expect(claudeSeat({})).toBe(true);
    expect(claudeSeat({ inference_route: "seat" })).toBe(true);
    expect(claudeSeat({ inference_route: "bedrock" })).toBe(false);
    expect(claudeSeat({ inference_provider: "codex" })).toBe(false);
    expect(claudeSeat(undefined)).toBe(false);
  });

  it("the agent's one login; on a per-person agent the speaker's, named as the config folder names them", () => {
    expect(loginOf({ inference_mode: "shared" }, "a1", "29:abc")).toEqual({ agent: "a1" });
    expect(loginOf({ inference_mode: "per_user" }, "a1", "29:ab-c_d")).toEqual({ agent: "a1", person: "29ab-c_d" });
    expect(loginOf({ inference_mode: "per_user" }, "a1", "::")).toBeUndefined();
    expect(loginOf({ inference_route: "bedrock" }, "a1", "u")).toBeUndefined();
  });
});

describe("the newer login wins when both copies exist (Cloud #573)", () => {
  const home = (agent: string, person?: string) => path.join(root, "agents", agent, ...(person ? ["users", person] : []));
  const file = (agent: string) => path.join(home(agent), LOGIN_FILE);
  const at = (n: number) => JSON.stringify({ claudeAiOauth: { accessToken: `a${n}`, refreshToken: `r${n}`, expiresAt: n } });
  const put = async (agent: string, text: string) => {
    await fs.mkdir(home(agent), { recursive: true });
    await fs.writeFile(file(agent), text);
  };

  it("an old local copy does not overwrite Cloud's newer one: Cloud's copy is written to the file", async () => {
    await put("a1", at(1000));
    const store = fakeStore({ "a1:": at(2000) });
    await createLoginSync({ store, home }).adopt("a1");
    expect(store.kept.get("a1:")).toBe(at(2000));
    expect(store.puts).toBe(0);
    expect(await fs.readFile(file("a1"), "utf8")).toBe(at(2000));
  });

  it("a newer local copy (Claude Code refreshed it) goes to Cloud", async () => {
    await put("a1", at(3000));
    const store = fakeStore({ "a1:": at(2000) });
    await createLoginSync({ store, home }).adopt("a1");
    expect(store.kept.get("a1:")).toBe(at(3000));
    expect(await fs.readFile(file("a1"), "utf8")).toBe(at(3000));
  });

  it("no expiry to compare: the local file wins, as before", async () => {
    await put("a1", LOGIN);
    const store = fakeStore({ "a1:": REFRESHED });
    await createLoginSync({ store, home }).adopt("a1");
    expect(store.kept.get("a1:")).toBe(LOGIN);
  });

  it("an agent that moves A -> B -> A keeps one working login", async () => {
    const cloud = fakeStore();
    const homeA = path.join(root, "A");
    const homeB = path.join(root, "B");
    const fileOf = (h: string) => path.join(h, "agents", "a1", LOGIN_FILE);
    const syncA = createLoginSync({ store: cloud, home: (a) => path.join(homeA, "agents", a) });
    const syncB = createLoginSync({ store: cloud, home: (a) => path.join(homeB, "agents", a) });
    await fs.mkdir(path.dirname(fileOf(homeA)), { recursive: true });
    await fs.writeFile(fileOf(homeA), at(1000)); // signed in on A
    await syncA.adopt("a1");
    await syncB.adopt("a1"); // the move to B: the login comes from Cloud
    expect(await fs.readFile(fileOf(homeB), "utf8")).toBe(at(1000));
    await fs.writeFile(fileOf(homeB), at(2000)); // Claude Code refreshed it on B (the refresh token rotated)
    await syncB.save("a1");
    await syncA.adopt("a1"); // the move back to A, which kept its old copy
    expect(await fs.readFile(fileOf(homeA), "utf8")).toBe(at(2000));
    expect(cloud.kept.get("a1:")).toBe(at(2000));
  });
});
