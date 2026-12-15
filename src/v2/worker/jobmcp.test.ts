// A job that brings its own MCP servers (docs/v2/contract.md, "MCP servers of a job"). The worker writes a per-run MCP configuration FILE (mode 600, in the run's own
// temp folder, never on a command line), passes its path to the harness, and deletes it at the end of the run, however the run ends. The header values are in
// that file and nowhere else: not in an event, a log, the prompt or the result.
import { describe, it, expect, afterEach, vi } from "vitest";
import { promises as fs } from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import type { TurnEvent, TurnRequest, TurnRunner } from "../../core/contracts";
import { EventRecorder } from "./events";
import { runHarnessJob, HarnessFailure, sweepJobDirs, type JobPayload } from "./job";
import { McpServerUnavailable } from "../../harness/claudecode";
import { errorOf } from "../jobs/routes";

afterEach(() => vi.restoreAllMocks());

const SECRET = "Bearer SECRET-VALUE-0123456789";
const servers = [
  { name: "crm", url: "https://crm.example.test/mcp", headers: { Authorization: SECRET } },
  { name: "docs", url: "http://localhost:9000/mcp", headers: { "X-Api-Key": "SECRET-KEY-abcdef" } },
];
const payload: JobPayload = { prompt: "p", gatewayToken: "w1.sig", timeoutSeconds: 5, mcpServers: servers };
const fake = (f: (req: TurnRequest, signal?: AbortSignal) => AsyncIterable<TurnEvent>): TurnRunner => ({ run: f });
const deps = (r: TurnRunner, seen?: (o: unknown) => void) => ({
  inference: "bedrock" as const,
  apiUrl: "http://api:8080/",
  // every name resolves to an ordinary address: no test here asks the real DNS
  lookup: async () => [{ address: "93.184.216.34" }],
  makeRunner: (_env: Record<string, string>, o?: unknown) => (seen?.(o), r),
});
const done = (text = "{}"): TurnEvent => ({ kind: "done", final: text, usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 } }) as TurnEvent;
const posix = process.platform !== "win32";

describe("a job with MCP servers", () => {
  it("the harness gets a config FILE in the run's own folder (mode 600) with the servers and their headers, and an MCP-only request", async () => {
    let seen: { req: TurnRequest; file: string; mode: number; dirMode: number } | undefined;
    const r = fake(async function* (req) {
      const stat = await fs.stat(req.mcpConfigFile!);
      seen = { req, file: await fs.readFile(req.mcpConfigFile!, "utf8"), mode: stat.mode & 0o777, dirMode: (await fs.stat(req.cwd!)).mode & 0o777 };
      yield done();
    });
    let opts: unknown;
    await runHarnessJob(deps(r, (o) => (opts = o)), "job1", payload, new AbortController().signal);
    expect(seen!.req.mcpOnly).toBe(true);
    expect(seen!.req.minimal).toBe(true); // the minimal profile: no account settings, a short system prompt (cloud#441)
    expect(seen!.req.lean).toBeFalsy();
    expect(path.dirname(seen!.req.mcpConfigFile!)).toBe(seen!.req.cwd); // in the run's own folder
    expect(JSON.parse(seen!.file)).toEqual({
      mcpServers: {
        // the harness is given the worker's local proxy, which connects to the address that was checked (mcppin.test.ts)
        crm: { type: "http", url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/[\w-]+\/crm\/mcp$/), headers: { Authorization: SECRET } },
        docs: { type: "http", url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/[\w-]+\/docs\/mcp$/), headers: { "X-Api-Key": "SECRET-KEY-abcdef" } },
      },
    });
    if (posix) {
      expect(seen!.mode).toBe(0o600);
      expect(seen!.dirMode & 0o077).toBe(0); // only the worker's user can read the folder
    }
    expect(opts).toMatchObject({ mcpServers: true }); // the runner is made for an agentic loop, not one turn
    expect(seen!.req.mcpServerNames).toEqual(["crm", "docs"]); // the harness is told which servers must be there
  });

  it("the file is written with mode 600 and \"wx\" (it must not exist yet): checked on the call, so it holds on every platform", async () => {
    const calls: { file: string; opts: unknown }[] = [];
    const real = fs.writeFile.bind(fs);
    vi.spyOn(fs, "writeFile").mockImplementation(((f: string, d: string, o: unknown) => (calls.push({ file: String(f), opts: o }), real(f, d, o as never))) as never);
    await runHarnessJob(deps(fake(async function* () { yield done(); })), "job1", payload, new AbortController().signal);
    const c = calls.filter((x) => x.file.endsWith("mcp.json"));
    expect(c).toHaveLength(1);
    expect(c[0].opts).toEqual({ mode: 0o600, flag: "wx" });
  });

  it("the file is gone when the run ends, when the harness fails, when the job is cancelled, and when it runs past its limit", async () => {
    const files: string[] = [];
    const ok = fake(async function* (req) { files.push(req.mcpConfigFile!); yield done(); });
    await runHarnessJob(deps(ok), "a", payload, new AbortController().signal);
    const broken = fake(async function* (req) { files.push(req.mcpConfigFile!); throw new Error("the harness crashed"); });
    await expect(runHarnessJob(deps(broken), "b", payload, new AbortController().signal)).rejects.toThrow();
    const ac = new AbortController();
    const hang = fake(async function* (req, signal) {
      files.push(req.mcpConfigFile!);
      setTimeout(() => ac.abort(), 50);
      await new Promise<void>((res) => signal!.addEventListener("abort", () => res(), { once: true }));
      yield { kind: "error", err: new Error("killed") } as TurnEvent;
    });
    await expect(runHarnessJob(deps(hang), "c", payload, ac.signal)).rejects.toMatchObject({ code: "cancelled" });
    const slow = fake(async function* (req, signal) {
      files.push(req.mcpConfigFile!);
      await new Promise<void>((res) => signal!.addEventListener("abort", () => res(), { once: true }));
      yield { kind: "error", err: new Error("killed") } as TurnEvent;
    });
    await expect(runHarnessJob(deps(slow), "d", { ...payload, timeoutSeconds: 1 }, new AbortController().signal)).rejects.toMatchObject({ code: "timeout" });
    expect(files).toHaveLength(4);
    for (const f of files) await expect(fs.stat(f), f).rejects.toThrow();
    for (const f of files) await expect(fs.stat(path.dirname(f)), f).rejects.toThrow(); // and its folder
  });

  it("a value is in the file and nowhere else: not in an event of the trace, not in the prompt event, not in the result, not in a log", async () => {
    const logs: string[] = [];
    for (const m of ["log", "error", "warn", "info"] as const) vi.spyOn(console, m).mockImplementation((...a) => void logs.push(a.join(" ")));
    vi.spyOn(process.stderr, "write").mockImplementation((c) => (logs.push(String(c)), true));
    vi.spyOn(process.stdout, "write").mockImplementation((c) => (logs.push(String(c)), true));
    const events: { kind: string; body: unknown }[] = [];
    const rec = new EventRecorder(async (b) => void events.push(...b), 50);
    const r = fake(async function* () {
      yield { kind: "text", text: "calling crm" } as TurnEvent;
      yield { kind: "tool", tool: "mcp__crm__lookup", text: JSON.stringify({ q: "acme" }) } as TurnEvent;
      yield done('{"a":1}');
    });
    const out = await runHarnessJob(deps(r), "job1", payload, new AbortController().signal, rec);
    await rec.close();
    const everything = JSON.stringify([events, out]) + logs.join(" ");
    expect(everything).not.toContain("SECRET-VALUE");
    expect(everything).not.toContain("SECRET-KEY");
    expect(events.some((e) => e.kind === "tool")).toBe(true); // the trace is there, without the values
  });

  it("a job with no servers is as before: lean, no file, one turn", async () => {
    let req: TurnRequest | undefined;
    let opts: unknown = "unset";
    const r = fake(async function* (q) { req = q; yield done(); });
    await runHarnessJob(deps(r, (o) => (opts = o)), "j", { prompt: "p", gatewayToken: "w1.sig" }, new AbortController().signal);
    expect(req!.lean).toBe(true);
    expect(req!.minimal).toBe(true);
    expect(req!.mcpConfigFile).toBeUndefined();
    expect(req!.mcpOnly).toBeUndefined();
    expect(opts).not.toMatchObject({ mcpServers: true });
  });

  it("an http host the operator allowed (the claim carries the list) is accepted; without the list it is refused", async () => {
    const r = fake(async function* () { yield done(); });
    const svc = [{ name: "svc", url: "http://crm-svc:8080/mcp", headers: { Authorization: SECRET } }];
    await expect(runHarnessJob(deps(r), "j", { ...payload, mcpServers: svc }, new AbortController().signal)).rejects.toBeInstanceOf(HarnessFailure);
    await expect(runHarnessJob(deps(r), "j", { ...payload, mcpServers: svc, mcpAllowedHosts: ["crm-svc"] }, new AbortController().signal)).resolves.toBeDefined();
  });

  it("a server that cannot be reached fails the job with mcp_server_unreachable, naming the server and never its url or header; the file is still removed", async () => {
    let file = "";
    const r = fake(async function* (req) {
      file = req.mcpConfigFile!;
      yield { kind: "error", err: new McpServerUnavailable([{ name: "crm", why: "not_connected" }, { name: "docs", why: "no_tools" }]) } as TurnEvent;
    });
    const e = await runHarnessJob(deps(r), "j", payload, new AbortController().signal).catch((x) => x);
    expect(e).toBeInstanceOf(HarnessFailure);
    expect(e.code).toBe("mcp_server_unreachable");
    expect(e.message).toContain('"crm"');
    expect(e.message).toContain('"docs"');
    for (const secret of ["SECRET", "example.test", "localhost:9000"]) expect(e.message).not.toContain(secret);
    await expect(fs.stat(file)).rejects.toThrow();
    // and the app sees that code, with that message
    expect(errorOf("failed", `${e.code}: ${e.message}`)).toEqual({ code: "mcp_server_unreachable", message: e.message });
  });

  it("a server whose name resolves to a metadata address fails the job before any file is written or the harness is started, naming the server only", async () => {
    let started = false;
    const r = fake(async function* () { started = true; yield done(); });
    const lookup = async (host: string) => (host === "crm.example.test" ? [{ address: "169.254.169.254" }] : [{ address: "93.184.216.34" }]);
    const e = await runHarnessJob({ ...deps(r), lookup }, "j", payload, new AbortController().signal).catch((x) => x);
    expect(e).toBeInstanceOf(HarnessFailure);
    expect(e.code).toBe("mcp_server_unreachable");
    expect(e.message).toContain('"crm"');
    for (const s of ["169.254", "example.test", "SECRET"]) expect(e.message).not.toContain(s);
    expect(started).toBe(false);
    // and an ordinary address goes on to run
    await expect(runHarnessJob({ ...deps(r), lookup: async () => [{ address: "93.184.216.34" }] }, "j", payload, new AbortController().signal)).resolves.toBeDefined();
  });

  it("a name that does not resolve fails the job (it no longer passes to the harness), naming the server only; nothing is started", async () => {
    let started = false;
    const r = fake(async function* () { started = true; yield done(); });
    const lookup = async (host: string) => {
      if (host === "crm.example.test") throw Object.assign(new Error("getaddrinfo ENOTFOUND " + host), { code: "ENOTFOUND" });
      return [{ address: "93.184.216.34" }];
    };
    const e = await runHarnessJob({ ...deps(r), lookup }, "j", payload, new AbortController().signal).catch((x) => x);
    expect(e).toBeInstanceOf(HarnessFailure);
    expect(e.code).toBe("mcp_server_unreachable");
    expect(e.message).toContain('"crm"');
    for (const s of ["example.test", "SECRET", "ENOTFOUND"]) expect(e.message).not.toContain(s);
    expect(started).toBe(false);
  });

  it("the proxy that the harness uses is stopped when the run ends, however it ends", async () => {
    const urls: string[] = [];
    const ok = fake(async function* (req) { urls.push(JSON.parse(await fs.readFile(req.mcpConfigFile!, "utf8")).mcpServers.crm.url); yield done(); });
    const bad = fake(async function* (req) { urls.push(JSON.parse(await fs.readFile(req.mcpConfigFile!, "utf8")).mcpServers.crm.url); throw new Error("harness crashed"); });
    await runHarnessJob(deps(ok), "j", payload, new AbortController().signal);
    await runHarnessJob(deps(bad), "j", payload, new AbortController().signal).catch(() => {});
    expect(urls).toHaveLength(2);
    for (const u of urls) {
      const port = Number(new URL(u).port);
      const open = await new Promise<boolean>((res) => { const s = net.connect(port, "127.0.0.1"); s.on("connect", () => (s.destroy(), res(true))); s.on("error", () => res(false)); });
      expect(open, u).toBe(false);
    }
  });

  it("a job whose servers cannot be put safely is refused, with a plain message and no value in it", async () => {
    const r = fake(async function* () { yield done(); });
    // With turn users the file would be written by the worker into a folder that is the user's: not done.
    await expect(runHarnessJob({ ...deps(r), turnUserUid: 20001 }, "j", payload, new AbortController().signal)).rejects.toMatchObject({ code: "harness_error", message: expect.stringMatching(/turn users/) });
    for (const bad of [{ name: "x y", url: "https://a.example/mcp", headers: {} }, { name: "ok", url: "ftp://a.example/mcp", headers: {} }, { name: "ok", url: "https://a.example/mcp", headers: { Authorization: "a\nb" } }]) {
      const e = await runHarnessJob(deps(r), "j", { ...payload, mcpServers: [bad] }, new AbortController().signal).catch((x) => x);
      expect(e).toBeInstanceOf(HarnessFailure);
      expect(String(e.message)).not.toContain("SECRET");
    }
  });
});

describe("sweepJobDirs: a folder that a crashed worker left", () => {
  it("removes job folders older than the limit, and only job folders of this worker's kind", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "sweep-"));
    const old = path.join(root, "tonoman-job-aaaa-1");
    const fresh = path.join(root, "tonoman-job-bbbb-2");
    const other = path.join(root, "something-else");
    for (const d of [old, fresh, other]) await fs.mkdir(d);
    await fs.writeFile(path.join(old, "mcp.json"), SECRET);
    const past = new Date(Date.now() - 3 * 3600_000);
    await fs.utimes(old, past, past);
    await fs.utimes(other, past, past);
    expect(await sweepJobDirs(root, 3600_000)).toBe(1);
    await expect(fs.stat(old)).rejects.toThrow();
    expect((await fs.stat(fresh)).isDirectory()).toBe(true);
    expect((await fs.stat(other)).isDirectory()).toBe(true);
    await fs.rm(root, { recursive: true, force: true });
  });
});
