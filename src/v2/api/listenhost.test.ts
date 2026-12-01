// `tonoman api` really listens on TONOMAN_API_HOST (QA's survivor: `listen(port, "0.0.0.0")` kept every test green). The REAL command is started as a child process on a throwaway database, bound to 127.0.0.2:
// it answers there and NOT on 127.0.0.1 (a socket on 0.0.0.0 would answer on both).
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import * as path from "node:path";
import { makeTestDb, type TestDb } from "../db/testdb";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 });
let t: TestDb;
let child: ChildProcess | undefined;
beforeAll(async () => {
  t = await makeTestDb("listenhost");
});
afterAll(async () => {
  child?.kill();
  await t.drop();
});

const start = (env: Record<string, string>) =>
  new Promise<{ said: string }>((resolve, reject) => {
    child = spawn(process.execPath, ["--import", "tsx", path.join(process.cwd(), "src", "cli.ts"), "api"], { env: { ...process.env, DATABASE_URL: t.url, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let said = "";
    const on = (d: Buffer) => {
      said += String(d);
      if (said.includes("runtime-api listening on")) resolve({ said });
    };
    child.stdout!.on("data", on);
    child.stderr!.on("data", on);
    child.on("error", reject);
    child.on("exit", (c) => reject(new Error(`runtime-api exited (${c}): ${said.slice(0, 300)}`)));
    setTimeout(() => reject(new Error("runtime-api did not start: " + said.slice(0, 300))), 40_000);
  });
const ask = (host: string, port: number) => fetch(`http://${host}:${port}/v1/roster`, { signal: AbortSignal.timeout(3000) }).then((r) => r.status, (e) => `refused: ${(e as { cause?: { code?: string } }).cause?.code ?? e}`);

describe("runtime-api listens where TONOMAN_API_HOST says", () => {
  it("bound to 127.0.0.2 it answers there (401: no token) and not on 127.0.0.1", async () => {
    const port = 20000 + Math.floor(Math.random() * 5000);
    const { said } = await start({ PORT: String(port), TONOMAN_API_HOST: "127.0.0.2" });
    expect(said).toContain(`runtime-api listening on 127.0.0.2:${port}`);
    expect(await ask("127.0.0.2", port)).toBe(401);
    expect(String(await ask("127.0.0.1", port))).toMatch(/^refused: ECONNREFUSED/);
  });
});
