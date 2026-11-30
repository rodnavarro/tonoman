// The MINIMAL profile of a job run (cloud#441). A job is one request with one answer, repeated every day for many companies. Claude Code's own prompt, the account's
// settings (CLAUDE.md, skills, memory) and the tool list cost a cache write of tens of thousands of tokens on each run. Measured on one machine with the same request
// and the same answer: a job with no tools 8.6k tokens in the prompt before, 0.7k after; a job with 1 MCP tool 20k before, 2.9k after.
import { describe, it, expect } from "vitest";
import { Runner, MINIMAL_SYSTEM_PROMPT } from "./claudecode";

const flag = (a: string[], f: string) => (a.indexOf(f) >= 0 ? a[a.indexOf(f) + 1] : undefined);
const local = () => new Runner({ local: true });

describe("a minimal run (jobs)", () => {
  it("reads no settings file, no skill or command, saves no session, and has a short system prompt of its own", () => {
    for (const req of [{ prompt: "p", lean: true, minimal: true }, { prompt: "p", mcpOnly: true, mcpConfigFile: "/t/m.json", minimal: true }]) {
      const a = local().localArgs(req as never);
      expect(flag(a, "--setting-sources"), JSON.stringify(req)).toBe(""); // no CLAUDE.md, no memory, no user skills or plugins
      expect(a).toContain("--disable-slash-commands");
      expect(a).toContain("--no-session-persistence");
      expect(flag(a, "--system-prompt")).toBe(MINIMAL_SYSTEM_PROMPT);
      expect(a).not.toContain("--append-system-prompt-file");
      expect(flag(a, "--tools")).toBe(""); // still no built-in tool
      expect(a).toContain("--strict-mcp-config"); // still no server but the job's own
    }
  });
  it("the system prompt is one fixed text, the same for every job: the part the cache can reuse; nothing of a job, a path or a date is in it", () => {
    const a = local().localArgs({ prompt: "one", lean: true, minimal: true, cwd: "/tmp/tonoman-job-aaaa" } as never);
    const b = local().localArgs({ prompt: "two, a different request", mcpOnly: true, mcpConfigFile: "/tmp/tonoman-job-bbbb/mcp.json", minimal: true, cwd: "/tmp/tonoman-job-bbbb" } as never);
    expect(flag(a, "--system-prompt")).toBe(flag(b, "--system-prompt"));
    expect(MINIMAL_SYSTEM_PROMPT).not.toMatch(/tonoman-job|\d{4}-\d{2}-\d{2}|\/tmp|https?:/);
    expect(MINIMAL_SYSTEM_PROMPT.length).toBeLessThan(600);
    expect(a.join(" ")).not.toContain("tonoman-job-bbbb");
  });
  it("a run that is not minimal is as before: the account's settings, no system prompt of its own, sessions kept", () => {
    const a = local().localArgs({ prompt: "p", lean: true } as never);
    expect(flag(a, "--setting-sources")).toBe("user");
    for (const f of ["--system-prompt", "--disable-slash-commands", "--no-session-persistence"]) expect(a).not.toContain(f);
    expect(flag(new Runner({ local: true, settingSources: "user,project" }).localArgs({ prompt: "p" } as never), "--setting-sources")).toBe("user,project");
  });
});
