// Which shell a turn got (a Plaud recap on a v2 stack said "I don't have shell access": nothing said whether the turn had `tonoman`, a full shell, or none).
import { describe, it, expect, vi, afterAll } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { Runner, shellOf } from "./claudecode";

describe("shellOf: the shell a turn gets", () => {
  const cli = { binDir: "/bin", env: {} };
  it("tonoman when the turn has the CLI, full for an agent set so, closed otherwise (a closed-shell runner), and none for a run with no tools", () => {
    expect(shellOf({ prompt: "p", cli } as never, true)).toBe("tonoman");
    expect(shellOf({ prompt: "p", cli, shell: "full" } as never, true)).toBe("full");
    expect(shellOf({ prompt: "p", shell: "full" } as never, true)).toBe("full");
    expect(shellOf({ prompt: "p" } as never, true)).toBe("closed"); // the v2 worker: no CLI for this turn, so Bash is shut
    expect(shellOf({ prompt: "p", lean: true, cli } as never, true)).toBe("none");
    expect(shellOf({ prompt: "p", mcpOnly: true } as never, true)).toBe("none");
    // a self-hosted runner has no closed shell: its own list decides
    expect(shellOf({ prompt: "p" } as never, false)).toBe("own list");
  });
});

const tmp = mkdtempSync(path.join(tmpdir(), "shell-log-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const fake = path.join(tmp, "fake.cjs");
writeFileSync(fake, 'process.stdin.resume();process.stdin.on("end",()=>process.stdout.write(JSON.stringify({type:"result",subtype:"success",is_error:false,result:"ok",num_turns:1})+String.fromCharCode(10)));setTimeout(()=>{},3000);');

describe("a turn says which shell it got", () => {
  it("one line at the start of the run, with the kind, and whether the turn had the tonoman CLI; no prompt, path or token in it", async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void lines.push(a.join(" ")));
    try {
      const run = async (req: object) => { for await (const _ of new Runner({ local: true, closedShell: true, bin: process.execPath, binArgs: [fake], cwd: tmp }).run({ prompt: "SECRET-PROMPT", cwd: tmp, ...req } as never)); };
      await run({});
      await run({ cli: { binDir: "/srv/bin", env: { TONOMAN_TOKEN: "tt1.SECRET.x" } } });
    } finally {
      spy.mockRestore();
    }
    const shell = lines.filter((l) => l.startsWith("turn: shell"));
    expect(shell).toEqual(["turn: shell closed (this turn has no tonoman CLI)", "turn: shell tonoman"]);
    expect(lines.join("\n")).not.toContain("SECRET");
  });
});
