import { describe, it, expect } from "vitest";
import { unsetBlankPaths } from "./emptyenv";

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
