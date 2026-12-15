import { describe, it, expect } from "vitest";
import { currentHarnessEnv, withHarnessEnv } from "./turnharnessenv";

describe("the harness settings of one turn", () => {
  it("are there inside the turn, and gone after it", async () => {
    expect(currentHarnessEnv()).toBeUndefined();
    const seen = await withHarnessEnv({ A: "1" }, async () => {
      await new Promise((r) => setTimeout(r, 5)); // across an await
      return currentHarnessEnv();
    });
    expect(seen).toEqual({ A: "1" });
    expect(currentHarnessEnv()).toBeUndefined();
  });
  it("two turns at the same time keep their own settings", async () => {
    const run = (v: string) =>
      withHarnessEnv({ T: v }, async () => {
        await new Promise((r) => setTimeout(r, v === "a" ? 20 : 1));
        return currentHarnessEnv()?.T;
      });
    expect(await Promise.all([run("a"), run("b")])).toEqual(["a", "b"]);
  });
  it("nothing or an empty set changes nothing (v1 gives none)", async () => {
    expect(await withHarnessEnv(undefined, async () => currentHarnessEnv())).toBeUndefined();
    expect(await withHarnessEnv({}, async () => currentHarnessEnv())).toBeUndefined();
  });
});
