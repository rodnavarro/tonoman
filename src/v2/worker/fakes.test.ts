// The test-only fakes of tools/v2-fakes (#392): they must not crash on a bad request, and must listen on loopback by default.
import { describe, it, expect, afterEach } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import * as net from "node:net";
import * as path from "node:path";

const dir = path.join(__dirname, "..", "..", "..", "tools", "v2-fakes");
const children: ChildProcess[] = [];
let child: ChildProcess | undefined;
afterEach(() => void children.splice(0).forEach((c) => c.kill()));

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
}

async function start(file: string, env: Record<string, string> = {}): Promise<number> {
  const port = await freePort();
  child = spawn(process.execPath, [path.join(dir, file)], { env: { ...process.env, PORT: String(port), ...env }, stdio: ["ignore", "ignore", "pipe"] });
  children.push(child);
  await new Promise<void>((resolve, reject) => {
    child!.stderr!.on("data", (d) => String(d).includes("listening") && resolve());
    child!.on("exit", () => reject(new Error("the fake exited")));
  });
  return port;
}

describe("plaud-fake", () => {
  it.each(["/__add", "/__expire"])("answers 400 to a body that is not JSON on %s, and keeps running", async (route) => {
    const port = await start("plaud-fake.mjs");
    const bad = await fetch(`http://127.0.0.1:${port}${route}`, { method: "POST", body: "{not json" });
    expect(bad.status).toBe(400);
    const ok = await fetch(`http://127.0.0.1:${port}/__state`); // before the fix the process was dead here
    expect(ok.status).toBe(200);
  });

  it("still takes a good control request", async () => {
    const port = await start("plaud-fake.mjs");
    expect((await (await fetch(`http://127.0.0.1:${port}/__expire`, { method: "POST", body: "{}" })).json()).expired).toBe(true);
  });

  it("listens on loopback by default (HOST widens it)", async () => {
    const port = await start("plaud-fake.mjs");
    expect(child!.pid).toBeDefined();
    const other = os_nonLoopback();
    if (other) await expect(fetch(`http://${other}:${port}/__state`, { signal: AbortSignal.timeout(1500) })).rejects.toBeDefined();
    const wide = await start("plaud-fake.mjs", { HOST: "0.0.0.0" });
    if (other) expect((await fetch(`http://${other}:${wide}/__state`)).status).toBe(200);
  });
});

describe("whisper-fake", () => {
  it("answers a transcription and lists the model, on loopback", async () => {
    const port = await start("whisper-fake.mjs");
    expect((await fetch(`http://127.0.0.1:${port}/v1/models`)).status).toBe(200);
    const r = await fetch(`http://127.0.0.1:${port}/v1/audio/transcriptions`, { method: "POST", body: "x" });
    expect((await r.json()).text).toContain("Fake transcript");
  });
});

/** An address of this machine that is not loopback, if it has one. */
function os_nonLoopback(): string | undefined {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const nets = require("node:os").networkInterfaces() as Record<string, { family: string; internal: boolean; address: string }[]>;
  for (const list of Object.values(nets)) for (const n of list ?? []) if (n.family === "IPv4" && !n.internal) return n.address;
  return undefined;
}
