import { describe, it, expect } from "vitest";
import { safeReason } from "./safereason";

describe("safeReason", () => {
  it("keeps the name and the plain words, and removes addresses, paths, bearer tokens, turn tokens and long secrets", () => {
    const e = new Error("fatal: unable to access 'https://x-access-token:fake_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123@git.example.test/org/brain.git/': Could not resolve host; open C:\\Users\\Rod\\brain\\.git\\index.lock failed; Authorization: Bearer abc.def; tt1.eyJ2.sig; /var/lib/tonoman/brain");
    e.name = "GitError";
    const s = safeReason(e, 400);
    expect(s).toMatch(/^GitError: fatal: unable to access/);
    expect(s).toContain("Could not resolve host");
    for (const leak of ["fake_", "git.example.test", "Users", "index.lock", "abc.def", "tt1.", "/var/lib"]) expect(s, leak).not.toContain(leak);
  });
  it("is cut to the length asked, and says something for a thing that is not an error", () => {
    expect(safeReason(new Error("x".repeat(500)), 50).length).toBeLessThanOrEqual(50);
    expect(safeReason("plain")).toBe("plain");
  });
});
