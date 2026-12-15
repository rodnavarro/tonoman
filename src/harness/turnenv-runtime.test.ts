// The worker's own sign-in and usage service (second-brain#628) keeps its address and token in the worker's environment. A turn must never see either:
// not the turn's harness, not the `tonoman` shell, not a program started as the turn's own user.
import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { Runner } from "./claudecode";
import { commandFor } from "./launch";
import { childEnv, scrubEnv } from "./turnenv";

const TOKEN = "art-0123456789abcdef-worker-only";
const URL_ = "http://127.0.0.1:41234";

const tmp = mkdtempSync(path.join(tmpdir(), "turnenv-rt-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
// A stand-in for the harness program: writes the environment it was started with to the file it is given, then answers.
const fake = path.join(tmp, "fake.cjs");
writeFileSync(fake, 'require("fs").writeFileSync(process.argv[2], JSON.stringify(process.env));process.stdin.resume();process.stdin.on("end",()=>process.stdout.write(JSON.stringify({type:"result",subtype:"success",is_error:false,result:"ok",num_turns:1})+String.fromCharCode(10)));setTimeout(()=>{},3000);');

describe("RUNTIME-SERVICE-NOT-IN-A-TURN: the worker's service address and token stay out of every turn's environment", () => {
  it("a seat turn with the tonoman shell: the harness is started without them, and still has the turn's own token", async () => {
    const out = path.join(tmp, "env-seat.json");
    const before = { t: process.env.AGENT_RUNTIME_TOKEN, u: process.env.AGENT_RUNTIME_URL };
    process.env.AGENT_RUNTIME_TOKEN = TOKEN;
    process.env.AGENT_RUNTIME_URL = URL_;
    try {
      const r = new Runner({ local: true, closedShell: true, bin: process.execPath, binArgs: [fake, out], cwd: tmp });
      for await (const _ of r.run({ prompt: "hello", cwd: tmp, cli: { binDir: "/srv/bin", env: { TONOMAN_TOKEN: "tt1.turn.own" } } } as never));
    } finally {
      if (before.t === undefined) delete process.env.AGENT_RUNTIME_TOKEN; else process.env.AGENT_RUNTIME_TOKEN = before.t;
      if (before.u === undefined) delete process.env.AGENT_RUNTIME_URL; else process.env.AGENT_RUNTIME_URL = before.u;
    }
    const env = JSON.parse(readFileSync(out, "utf8")) as Record<string, string>;
    expect(env.AGENT_RUNTIME_TOKEN).toBeUndefined();
    expect(env.AGENT_RUNTIME_URL).toBeUndefined();
    expect(JSON.stringify(env)).not.toContain(TOKEN);
    expect(JSON.stringify(env)).not.toContain(URL_);
    expect(env.TONOMAN_TOKEN).toBe("tt1.turn.own"); // what this one turn IS given is still there
  });

  it("a program started as the turn's own user (TONOMAN_TURN_USERS): the command's environment has neither", () => {
    const worker = { PATH: "/usr/bin", AGENT_RUNTIME_TOKEN: TOKEN, AGENT_RUNTIME_URL: URL_, TONOMAN_WORKER_TOKEN: "worker-secret" };
    const c = commandFor({ uid: 20001, home: "/srv/tonoman/homes/20001" }, "claude", ["-p"], worker, { CLAUDE_CONFIG_DIR: "/srv/tonoman/homes/20001/claude" });
    expect(Object.keys(c.env)).not.toContain("AGENT_RUNTIME_TOKEN");
    expect(Object.keys(c.env)).not.toContain("AGENT_RUNTIME_URL");
    expect(JSON.stringify(c.env)).not.toContain(TOKEN);
    expect(c.env.PATH).toBe("/usr/bin");
  });

  it("the two environment builders on their own", () => {
    const base = { PATH: "/usr/bin", AGENT_RUNTIME_TOKEN: TOKEN, AGENT_RUNTIME_URL: URL_ };
    expect(scrubEnv(base)).toEqual({ PATH: "/usr/bin" });
    expect(childEnv(base)).toEqual({ PATH: "/usr/bin" });
  });
});
