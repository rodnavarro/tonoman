import { describe, it, expect, vi } from "vitest";
import { unsetBlankPaths, PATH_SETTINGS } from "./emptyenv";
import { runWorkerV2 } from "./main";

describe("unsetBlankPaths", () => {
  it("removes an empty or blank state folder setting, so the worker's default is used, and says which", () => {
    const env: NodeJS.ProcessEnv = { TONOMAN_STATE_ROOT: "", TONOMAN_IDENTITY_DIR: "   ", OTHER: "" };
    expect(unsetBlankPaths(env)).toEqual(["TONOMAN_STATE_ROOT", "TONOMAN_IDENTITY_DIR"]);
    expect(env).toEqual({ OTHER: "" });
  });
  it("leaves a real value and an unset setting alone", () => {
    const env: NodeJS.ProcessEnv = { TONOMAN_STATE_ROOT: "/home/tonoman/state" };
    expect(unsetBlankPaths(env)).toEqual([]);
    expect(env).toEqual({ TONOMAN_STATE_ROOT: "/home/tonoman/state" });
  });
  it("the state folder is then read as unset by the `??` of the worker's code", () => {
    const env: NodeJS.ProcessEnv = { TONOMAN_STATE_ROOT: "" };
    unsetBlankPaths(env);
    expect(env.TONOMAN_STATE_ROOT ?? "default").toBe("default");
  });
});

describe("the worker's start", () => {
  it("treats a blank state folder setting as not set before anything else is read (the call in runWorkerV2)", async () => {
    const before = { root: process.env.TONOMAN_STATE_ROOT, id: process.env.TONOMAN_IDENTITY_DIR };
    process.env.TONOMAN_STATE_ROOT = "";
    process.env.TONOMAN_IDENTITY_DIR = " ";
    const err: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(((x: unknown) => (err.push(String(x)), true)) as never);
    try {
      await expect(runWorkerV2({})).rejects.toThrow(/TONOMAN_API_URL/); // stops at the first missing setting, after the blank paths were dealt with
      expect(process.env.TONOMAN_STATE_ROOT).toBeUndefined();
      expect(process.env.TONOMAN_IDENTITY_DIR).toBeUndefined();
      expect(err.join("")).toMatch(/TONOMAN_STATE_ROOT, TONOMAN_IDENTITY_DIR was set to an empty value/);
    } finally {
      spy.mockRestore();
      if (before.root === undefined) delete process.env.TONOMAN_STATE_ROOT;
      else process.env.TONOMAN_STATE_ROOT = before.root;
      if (before.id === undefined) delete process.env.TONOMAN_IDENTITY_DIR;
      else process.env.TONOMAN_IDENTITY_DIR = before.id;
    }
  });
});

describe("every folder setting of the worker, one by one", () => {
  it("the list holds every folder setting that the worker's code reads with `??` (state, identity, secrets, Claude and Codex homes, workdir) and the worker-side state root of the stack", () => {
    expect([...PATH_SETTINGS].sort()).toEqual(["CLAUDE_CONFIG_ROOT", "CODEX_HOME", "TONOMAN_IDENTITY_DIR", "TONOMAN_SECRETS_DIR", "TONOMAN_STATE_ROOT", "TONOMAN_STATE_ROOT_WORKER", "TONOMAN_WORKDIR"]);
  });
  for (const name of PATH_SETTINGS) {
    it(`${name}: blank is not set at the worker's start, both in the process environment and in the environment it is given`, async () => {
      const before = process.env[name];
      process.env[name] = "";
      const given: NodeJS.ProcessEnv = { [name]: "  " };
      const spy = vi.spyOn(process.stderr, "write").mockImplementation((() => true) as never);
      try {
        await expect(runWorkerV2(given)).rejects.toThrow(/TONOMAN_API_URL/);
        expect(process.env[name], "process.env").toBeUndefined();
        expect(given[name], "the environment given to runWorkerV2").toBeUndefined();
      } finally {
        spy.mockRestore();
        if (before === undefined) delete process.env[name];
        else process.env[name] = before;
      }
    });
  }
});
