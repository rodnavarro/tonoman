// The `tonoman` command for a v2 turn, made from the turn token alone (docs/v2/contract.md, "The tonoman command in a turn"). Before this, only the v1 brain broker made one,
// so a v2 turn had no `tonoman` and a closed shell ("I don't have shell access").
import { describe, it, expect, afterAll } from "vitest";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { promises as fs, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import type { TurnEvent, TurnRequest } from "../../core/contracts";
import { cliSource } from "../../brains/cli";
import { shellOf } from "../../harness/claudecode";
import { withHarnessEnv } from "../../harness/turnharnessenv";
import { createTurnCli, turnCliEnv, cliRun } from "./turncli";
import { startLocalTools, type LocalTools } from "./toolserver";

const TOKEN = "tt1.eyJ2IjoxfQ.c2lnbmF0dXJl";
const API = "http://api.example.test:8080";
const tmp = mkdtempSync(path.join(tmpdir(), "turncli-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const posix = process.platform !== "win32";

describe("turnCliEnv: only what the turn token gives", () => {
  it("is exactly TONOMAN_API_URL and TONOMAN_TOKEN, whatever else the harness environment holds", () => {
    const harness = { TONOMAN_API_URL: API + "/", TONOMAN_TOKEN: TOKEN, ANTHROPIC_CUSTOM_HEADERS: "x-tonoman-gateway-token: GW", AWS_ACCESS_KEY_ID: "AKIA", AWS_REGION: "us-east-1", TONOMANCLOUD_API_TOKEN: "pool" };
    expect(turnCliEnv(harness)).toEqual({ TONOMAN_API_URL: API, TONOMAN_TOKEN: TOKEN });
  });
  it("is nothing without a valid token and address: the shell then stays closed", () => {
    for (const h of [undefined, {}, { TONOMAN_API_URL: API }, { TONOMAN_TOKEN: TOKEN }, { TONOMAN_API_URL: API, TONOMAN_TOKEN: "not-a-token" }, { TONOMAN_API_URL: "ftp://x", TONOMAN_TOKEN: TOKEN }, { TONOMAN_API_URL: "http://a b", TONOMAN_TOKEN: TOKEN }]) {
      expect(turnCliEnv(h as never), JSON.stringify(h)).toBeUndefined();
    }
  });
});

describe("createTurnCli: the command is installed once, from the one CLI source", () => {
  it("a folder that holds `tonoman` and nothing else; the CLI is the very text of src/brains/cli.ts; the wrapper uses an absolute node; a second call installs nothing", async () => {
    const dir = path.join(tmp, "tools");
    const install = createTurnCli(dir, process.execPath);
    const bin = await install();
    expect(bin).toBe(path.join(dir, "bin"));
    expect(await fs.readdir(bin)).toEqual(["tonoman"]);
    expect(await fs.readFile(path.join(dir, "tonoman-cli.cjs"), "utf8")).toBe(cliSource);
    const wrapper = await fs.readFile(path.join(bin, "tonoman"), "utf8");
    expect(wrapper).toContain(JSON.stringify(process.execPath));
    if (posix) {
      expect((await fs.stat(path.join(bin, "tonoman"))).mode & 0o777).toBe(0o755);
      expect((await fs.stat(path.join(dir, "tonoman-cli.cjs"))).mode & 0o222).toBe(0o200); // the owner writes; nobody else
    }
    const mtime = (await fs.stat(path.join(dir, "tonoman-cli.cjs"))).mtimeMs;
    expect(await install()).toBe(bin);
    expect((await fs.stat(path.join(dir, "tonoman-cli.cjs"))).mtimeMs).toBe(mtime);
  });
  it.skipIf(!posix)("the folders and files are readable and runnable by every user even when the worker's umask is strict (Linux only: Windows has no such modes)", async () => {
    // A strict umask makes every new folder 700 and every new file 600. Without the chmod of installCli a turn's own user could not run `tonoman`.
    const old = process.umask(0o077);
    try {
      const dir = path.join(tmp, "strict", "tools");
      const bin = await createTurnCli(dir)();
      const mode = async (p: string) => (await fs.stat(p)).mode & 0o777;
      expect(await mode(dir)).toBe(0o755); // the folder that holds both: others must be able to walk through it
      expect(await mode(bin)).toBe(0o755);
      expect(await mode(path.join(dir, "tonoman-cli.cjs"))).toBe(0o644); // read by others, written by the owner only
      expect(await mode(path.join(bin, "tonoman"))).toBe(0o755);
    } finally {
      process.umask(old);
    }
  });
  it.skipIf(!posix)("the installed command really calls Tonoman Cloud with the turn token", async () => {
    const seen: { url?: string; auth?: string }[] = [];
    const cloud = createServer((req, res) => {
      seen.push({ url: req.url, auth: String(req.headers.authorization) });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ vaults: [{ id: "v1", name: "Ana's vault", mode: "write", home: true, index: "# Ana" }] }));
    });
    await new Promise<void>((r) => cloud.listen(0, "127.0.0.1", r));
    try {
      const bin = await createTurnCli(path.join(tmp, "tools2"))();
      const env = { PATH: "/usr/bin:/bin", ...turnCliEnv({ TONOMAN_API_URL: `http://127.0.0.1:${(cloud.address() as AddressInfo).port}`, TONOMAN_TOKEN: TOKEN }) };
      const out = await new Promise<string>((ok) => execFile(path.join(bin, "tonoman"), ["vault", "list"], { env, timeout: 20_000 }, (_e, so, se) => ok(so + se)).stdin?.end(""));
      expect(out).toContain("Ana's vault");
      expect(seen[0]).toEqual({ url: "/v1/turn/vaults", auth: `Bearer ${TOKEN}` });
    } finally {
      cloud.closeAllConnections();
      cloud.close();
    }
  });
});

describe("cliRun: a run of a turn that has a turn token gets the command; one without does not", () => {
  const captured = () => {
    const reqs: TurnRequest[] = [];
    const run = async function* (req: TurnRequest): AsyncGenerator<TurnEvent> {
      reqs.push(req);
      yield { kind: "done", final: "ok" } as TurnEvent;
    };
    return { reqs, run };
  };
  const install = async () => "/srv/tools/bin";
  const drain = async (it: AsyncIterable<TurnEvent>) => { for await (const _ of it); };

  it("with the turn token in the harness environment: cli = { binDir, env: the two variables }, and the shell is `tonoman`", async () => {
    const { reqs, run } = captured();
    await withHarnessEnv({ TONOMAN_API_URL: API, TONOMAN_TOKEN: TOKEN, ANTHROPIC_CUSTOM_HEADERS: "x-tonoman-gateway-token: GW" }, () => drain(cliRun(run, install)({ prompt: "p" } as TurnRequest)));
    expect(reqs[0].cli).toEqual({ binDir: "/srv/tools/bin", env: { TONOMAN_API_URL: API, TONOMAN_TOKEN: TOKEN } });
    expect(shellOf(reqs[0], true)).toBe("tonoman");
  });
  it("with no turn token (no environment, or none in it): no cli, and the shell stays closed", async () => {
    const { reqs, run } = captured();
    await drain(cliRun(run, install)({ prompt: "p" } as TurnRequest));
    await withHarnessEnv({ ANTHROPIC_CUSTOM_HEADERS: "x" }, () => drain(cliRun(run, install)({ prompt: "p" } as TurnRequest)));
    expect(reqs.map((r) => r.cli)).toEqual([undefined, undefined]);
    expect(shellOf(reqs[0], true)).toBe("closed");
  });
  it("a run with no tools (lean, mcpOnly), and one that already has a cli, are left as they are", async () => {
    const { reqs, run } = captured();
    const own = { binDir: "/v1/bin", env: { TONOMAN_BRAIN_TOKEN: "b" } };
    await withHarnessEnv({ TONOMAN_API_URL: API, TONOMAN_TOKEN: TOKEN }, async () => {
      await drain(cliRun(run, install)({ prompt: "p", lean: true } as TurnRequest));
      await drain(cliRun(run, install)({ prompt: "p", mcpOnly: true } as TurnRequest));
      await drain(cliRun(run, install)({ prompt: "p", cli: own } as TurnRequest));
    });
    expect(reqs.map((r) => r.cli)).toEqual([undefined, undefined, own]);
  });
  it("an agent set to a full shell keeps it (the command is added, the shell is not narrowed or widened)", async () => {
    const { reqs, run } = captured();
    await withHarnessEnv({ TONOMAN_API_URL: API, TONOMAN_TOKEN: TOKEN }, () => drain(cliRun(run, install)({ prompt: "p", shell: "full" } as TurnRequest)));
    expect(shellOf(reqs[0], true)).toBe("full");
  });
  it("a command that cannot be installed ends the run with an error that has no token in it", async () => {
    const { run } = captured();
    const bad = async () => { throw new Error("EACCES: cannot write /srv/tools"); };
    const e = await withHarnessEnv({ TONOMAN_API_URL: API, TONOMAN_TOKEN: TOKEN }, () => drain(cliRun(run, bad)({ prompt: "p" } as TurnRequest))).catch((x) => x as Error);
    expect(String(e.message)).toMatch(/tonoman command/);
    expect(String(e.message)).not.toContain(TOKEN);
  });
});

describe("cliRun with the worker's tools: the turn is granted its groups, the command is told where they are, and the grant ends with the run", () => {
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const TT = `tt1.${b64({ v: 1, pool: "p", agent: "g-ana", user: "UANA", turn: "w1", iat: 1, exp: Math.floor(Date.now() / 1000) + 600 })}.c2ln`;
  const env = { TONOMAN_API_URL: API, TONOMAN_TOKEN: TT };
  const install = async () => "/srv/tools/bin";
  let server: LocalTools | undefined;
  afterAll(async () => void (await server?.close()));
  const call = (url: string, group: string, token: string) =>
    fetch(`${url}/tool/${group}/list`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{}" }).then((r) => r.status);
  const drain = async (it: AsyncIterable<TurnEvent>) => { for await (const _ of it); };

  it("while the run goes on the token works for the agent's groups only; the command gets the address and the list; when the run ends the token stops working", async () => {
    server = await startLocalTools({ call: async () => ({ status: 200, text: "ok" }) });
    const seen: { cli: TurnRequest["cli"]; during: number[] }[] = [];
    const run = async function* (req: TurnRequest): AsyncGenerator<TurnEvent> {
      seen.push({ cli: req.cli, during: [await call(server!.url, "plaud", TT), await call(server!.url, "web", TT)] });
      yield { kind: "done", final: "ok" } as TurnEvent;
    };
    const asked: string[] = [];
    const wrapped = cliRun(run, install, { tools: async () => server!, groupsOf: (guid) => (asked.push(guid), ["plaud", "calendar"]) });
    await withHarnessEnv(env, () => drain(wrapped({ prompt: "p" } as TurnRequest)));
    expect(asked).toEqual(["g-ana"]); // the groups come from the agent the token names
    expect(seen[0].cli?.env).toEqual({ TONOMAN_API_URL: API, TONOMAN_TOKEN: TT, TONOMAN_LOCAL_URL: server.url, TONOMAN_LOCAL_TOOLS: "plaud,calendar" });
    expect(seen[0].during).toEqual([200, 403]);
    expect(await call(server.url, "plaud", TT)).toBe(401); // released
  });
  it("the grant also ends when the run fails, and an agent with no tool group gets no server address and no grant", async () => {
    server = await startLocalTools({ call: async () => ({ status: 200, text: "ok" }) });
    const boom = async function* (): AsyncGenerator<TurnEvent> { throw new Error("harness crashed"); };
    const w = cliRun(boom, install, { tools: async () => server!, groupsOf: () => ["plaud"] });
    await expect(withHarnessEnv(env, () => drain(w({ prompt: "p" } as TurnRequest)))).rejects.toThrow(/crashed/);
    expect(await call(server.url, "plaud", TT)).toBe(401);
    const seen: TurnRequest["cli"][] = [];
    const none = async function* (req: TurnRequest): AsyncGenerator<TurnEvent> { seen.push(req.cli); yield { kind: "done", final: "" } as TurnEvent; };
    await withHarnessEnv(env, () => drain(cliRun(none, install, { tools: async () => server!, groupsOf: () => [] })({ prompt: "p" } as TurnRequest)));
    expect(seen[0]?.env).toEqual({ TONOMAN_API_URL: API, TONOMAN_TOKEN: TT });
  });
  it("without a worker server the command is as before (the first version of this feature)", async () => {
    const seen: TurnRequest["cli"][] = [];
    const run = async function* (req: TurnRequest): AsyncGenerator<TurnEvent> { seen.push(req.cli); yield { kind: "done", final: "" } as TurnEvent; };
    await withHarnessEnv(env, () => drain(cliRun(run, install)({ prompt: "p" } as TurnRequest)));
    expect(seen[0]?.env).toEqual({ TONOMAN_API_URL: API, TONOMAN_TOKEN: TT });
  });
});
