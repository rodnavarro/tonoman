import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { alivePath, touchAlive, aliveExitCode } from "./alive";

let dir: string;
let file: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "alive-"));
  file = path.join(dir, ".tonoman-alive");
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe("alivePath", () => {
  it("is in HOME by default, and TONOMAN_ALIVE_FILE can change it", () => {
    expect(alivePath({ HOME: "/home/tonoman" })).toBe(path.join("/home/tonoman", ".tonoman-alive"));
    expect(alivePath({ HOME: "/h", TONOMAN_ALIVE_FILE: "/run/alive" })).toBe("/run/alive");
  });
});

describe("the liveness file", () => {
  it("a fresh file means alive (exit 0)", async () => {
    await touchAlive(file);
    expect(await aliveExitCode(file, 60)).toBe(0);
  });

  it("a file older than the limit means not alive (exit 1)", async () => {
    await touchAlive(file);
    const old = new Date(Date.now() - 120_000);
    await fs.utimes(file, old, old);
    expect(await aliveExitCode(file, 60)).toBe(1);
    expect(await aliveExitCode(file, 300)).toBe(0);
  });

  it("no file means not alive", async () => {
    expect(await aliveExitCode(file, 60)).toBe(1);
  });

  it("touching again makes an old file fresh", async () => {
    await touchAlive(file);
    const old = new Date(Date.now() - 120_000);
    await fs.utimes(file, old, old);
    await touchAlive(file);
    expect(await aliveExitCode(file, 60)).toBe(0);
  });

  it("touching never throws, even when the folder is not there", async () => {
    await expect(touchAlive(path.join(dir, "no", "such", "alive"))).resolves.toBeUndefined();
  });
});
