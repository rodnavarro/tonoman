import { describe, it, expect } from "vitest";
import { defaultConfigHome } from "./claudecode";

const writable = () => true;
const notWritable = () => false;

describe("the default Claude config home", () => {
  it("is CLAUDE_CONFIG_ROOT when it is set, whoever runs", () => {
    expect(defaultConfigHome({ CLAUDE_CONFIG_ROOT: "/data/claude", HOME: "/home/x" }, 1000, writable)).toBe("/data/claude");
    expect(defaultConfigHome({ CLAUDE_CONFIG_ROOT: "/data/claude" }, 0, writable)).toBe("/data/claude");
  });
  it("is $HOME/.claude for a process that is not root, when HOME is writable (the v2 worker: the session files must be saved)", () => {
    expect(defaultConfigHome({ HOME: "/home/tonoman" }, 1000, writable)).toBe("/home/tonoman/.claude");
    expect(defaultConfigHome({ HOME: "/home/tonoman/" }, 1000, writable)).toBe("/home/tonoman/.claude");
  });
  it("stays /root/.claude as root, whatever HOME says (v1 does not change)", () => {
    expect(defaultConfigHome({ HOME: "/root" }, 0, writable)).toBe("/root/.claude");
    expect(defaultConfigHome({ HOME: "/" }, 0, writable)).toBe("/root/.claude");
    expect(defaultConfigHome({}, 0, writable)).toBe("/root/.claude");
  });
  it("falls back to /root/.claude when HOME is not set or not writable", () => {
    expect(defaultConfigHome({}, 1000, writable)).toBe("/root/.claude");
    expect(defaultConfigHome({ HOME: "/home/tonoman" }, 1000, notWritable)).toBe("/root/.claude");
  });
});
