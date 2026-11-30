// The channel tokens of a Cloud agent come BY REFERENCE: the row has `botTokenRef` and `appTokenRef` ("<secret>:<key>"),
// and the worker reads each from its mounted secrets directory. The tokens are in the worker only: runtime-api serves the
// refs, never a value. One worker can then serve several Slack agents, each with its own tokens.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import fixture from "./fixtures/cloud-agent-row.json";
import { wire } from "../../worker/worker";
import { readMountedSecret } from "../../core/secretref";
import type { AddressInfo } from "node:net";
import { makeTestDb } from "../db/testdb";
import { createApi, hashToken } from "../api/server";
import { configFromRoster } from "./runtime";
import { resolveCloudTokens } from "./secrets";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 }); // a test that makes a database needs room on a busy machine
let dir: string;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "secrets-"));
  const put = (secret: string, key: string, v: string) => {
    fs.mkdirSync(path.join(dir, secret), { recursive: true });
    fs.writeFileSync(path.join(dir, secret, key), v + "\n"); // a mounted file ends with a newline
  };
  put("slack-a", "BOT", "xoxb-AAA-secret");
  put("slack-a", "APP", "xapp-AAA-secret");
  put("slack-b", "BOT", "xoxb-BBB-secret");
  put("slack-b", "APP", "xapp-BBB-secret");
  fs.writeFileSync(path.join(path.dirname(dir), "outside-secret"), "not-in-the-mount");
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const SAVED = { bot: process.env.SLACK_BOT_TOKEN, app: process.env.SLACK_APP_TOKEN };
beforeEach(() => {
  delete process.env.SLACK_BOT_TOKEN; // the point: no token in the environment
  delete process.env.SLACK_APP_TOKEN;
});
afterEach(() => {
  for (const [k, v] of [["SLACK_BOT_TOKEN", SAVED.bot], ["SLACK_APP_TOKEN", SAVED.app]] as const) (v === undefined ? delete process.env[k] : (process.env[k] = v));
  vi.restoreAllMocks();
});

const agent = (guid: string, over: Record<string, unknown> = {}) => ({ id: guid, source: "cloud" as const, config: { ...fixture.config, guid, name: guid, botTokenRef: "slack-a:BOT", appTokenRef: "slack-a:APP", ...over } as Record<string, unknown> });

describe("readMountedSecret", () => {
  it("reads <secret>:<key> from the directory and trims the newline", async () => {
    expect(await readMountedSecret("slack-a:BOT", dir)).toBe("xoxb-AAA-secret");
  });
  it("is empty for a file that is not there, and for a ref that is not valid", async () => {
    expect(await readMountedSecret("slack-a:NOPE", dir)).toBe("");
    expect(await readMountedSecret("no-colon", dir)).toBe("");
    expect(await readMountedSecret("", dir)).toBe("");
  });
  it("refuses a ref whose parts are not names, and never reads a file outside the mount", async () => {
    for (const ref of ["..:outside-secret", "slack-a:../../outside-secret", "../x:y", "a/b:c", "slack-a:/etc/passwd"]) expect(await readMountedSecret(ref, dir)).toBe("");
  });
});

describe("resolveCloudTokens", () => {
  it("resolves each agent's own tokens by its own refs", async () => {
    const t = await resolveCloudTokens([agent("ga"), agent("gb", { botTokenRef: "slack-b:BOT", appTokenRef: "slack-b:APP" })], { dir });
    expect(t.get("ga")).toEqual({ bot: "xoxb-AAA-secret", app: "xapp-AAA-secret" });
    expect(t.get("gb")).toEqual({ bot: "xoxb-BBB-secret", app: "xapp-BBB-secret" });
  });
  it("leaves out a row that is not a Cloud row, and a row with no refs", async () => {
    const t = await resolveCloudTokens([{ id: "f", source: "file", config: {} }, agent("g0", { botTokenRef: null, appTokenRef: null })], { dir });
    expect([...t.keys()]).toEqual([]);
  });
  it("says which ref could not be read, and never a token", async () => {
    const log: string[] = [];
    const t = await resolveCloudTokens([agent("gx", { botTokenRef: "slack-a:MISSING" })], { dir, log: (l) => log.push(l) });
    expect(t.get("gx")).toEqual({ bot: "", app: "xapp-AAA-secret" });
    expect(log.join("\n")).toContain("slack-a:MISSING");
    expect(log.join("\n")).not.toMatch(/xoxb|xapp|secret"/);
  });
});

describe("the Config of a worker whose tokens are in no environment", () => {
  it("two Slack agents, each wired with its own tokens: more than one Slack agent on one worker", async () => {
    const rows = [agent("ga"), agent("gb", { botTokenRef: "slack-b:BOT", appTokenRef: "slack-b:APP" })];
    const tokens = await resolveCloudTokens(rows, { dir });
    const cfg = configFromRoster(rows, { tokens });
    expect(cfg.agents.map((a) => [a.name, a.slack?.bot_token, a.slack?.app_token])).toEqual([
      ["ga", "xoxb-AAA-secret", "xapp-AAA-secret"],
      ["gb", "xoxb-BBB-secret", "xapp-BBB-secret"],
    ]);
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    expect([...wire(cfg, new Set()).keys()].sort()).toEqual(["ga", "gb"]);
  });

  it("an agent whose ref cannot be read is left out (never given another agent's token from the environment), and the others stay", async () => {
    process.env.SLACK_BOT_TOKEN = "xoxb-ENV";
    process.env.SLACK_APP_TOKEN = "xapp-ENV";
    const log: string[] = [];
    const rows = [agent("ga"), agent("gx", { botTokenRef: "slack-a:MISSING" })];
    const tokens = await resolveCloudTokens(rows, { dir });
    const cfg = configFromRoster(rows, { tokens, log: (l) => log.push(l) });
    expect(cfg.agents.map((a) => a.name)).toEqual(["ga"]);
    expect(log.join("\n")).toMatch(/gx|slack-a:MISSING/);
    expect(log.join("\n")).not.toMatch(/xoxb|xapp/);
  });

  it("an agent with no refs keeps the old way: its tokens come from the environment at wire()", async () => {
    process.env.SLACK_BOT_TOKEN = "xoxb-ENV";
    process.env.SLACK_APP_TOKEN = "xapp-ENV";
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const rows = [agent("g0", { botTokenRef: null, appTokenRef: null })];
    const cfg = configFromRoster(rows, { tokens: await resolveCloudTokens(rows, { dir }) });
    expect(cfg.agents.map((a) => a.name)).toEqual(["g0"]);
    expect([...wire(cfg, new Set()).keys()]).toEqual(["g0"]);
  });
});

describe("registry refs (a Slack app made in the Hub): the values come with the roster, from runtime-api", () => {
  const reg = (guid: string, resolved?: { botToken?: string; appToken?: string }) => ({ ...agent(guid, { botTokenRef: `registry:slack.bot-token:${guid}`, appTokenRef: `registry:slack.app-token:${guid}` }), ...(resolved ? { resolved } : {}) });
  it("uses the values of `resolved`, so the agent is in the Config with its own tokens and the worker never asks Cloud", async () => {
    const rows = [reg("ga", { botToken: "xoxb-REG-a", appToken: "xapp-REG-a" }), reg("gb", { botToken: "xoxb-REG-b", appToken: "xapp-REG-b" })];
    const tokens = await resolveCloudTokens(rows, { dir });
    expect(tokens.get("ga")).toEqual({ bot: "xoxb-REG-a", app: "xapp-REG-a" });
    const cfg = configFromRoster(rows, { tokens });
    expect(cfg.agents.map((a) => [a.name, a.slack?.bot_token, a.slack?.app_token])).toEqual([["ga", "xoxb-REG-a", "xapp-REG-a"], ["gb", "xoxb-REG-b", "xapp-REG-b"]]);
  });
  it("an agent whose registry ref has no value is left out, and the log names the ref, never a value", async () => {
    const log: string[] = [];
    const rows = [reg("ga", { botToken: "xoxb-REG-a", appToken: "xapp-REG-a" }), reg("gx", { botToken: "xoxb-REG-x" }), reg("gy")];
    const tokens = await resolveCloudTokens(rows, { dir, log: (l) => log.push(l) });
    const cfg = configFromRoster(rows, { tokens, log: (l) => log.push(l) });
    expect(cfg.agents.map((a) => a.name)).toEqual(["ga"]);
    const text = log.join(String.fromCharCode(10));
    expect(text).toContain("registry:slack.app-token:gx");
    expect(text).toContain("registry:slack.bot-token:gy");
    expect(text).not.toMatch(/REG-/);
  });
  it("a mounted ref and a registry ref can be mixed in one agent", async () => {
    const row = { ...agent("gm", { botTokenRef: "slack-a:BOT", appTokenRef: "registry:slack.app-token:gm" }), resolved: { appToken: "xapp-REG-m" } };
    expect((await resolveCloudTokens([row], { dir })).get("gm")).toEqual({ bot: "xoxb-AAA-secret", app: "xapp-REG-m" });
  });
  it("a value in `resolved` is not used for a mounted ref (a file agent cannot be made to take another token)", async () => {
    const row = { ...agent("gz", { botTokenRef: "slack-a:BOT", appTokenRef: "slack-a:APP" }), resolved: { botToken: "xoxb-OTHER", appToken: "xapp-OTHER" } };
    expect((await resolveCloudTokens([row], { dir })).get("gz")).toEqual({ bot: "xoxb-AAA-secret", app: "xapp-AAA-secret" });
  });
});

describe("runtime-api serves refs and never a token", () => {
  it("the roster answer of runtime-api carries the refs of a Cloud agent, and no value of them", async () => {
    const t = await makeTestDb("secretsroster");
    try {
      await t.pool.query("INSERT INTO pool (id, name, token_hash) VALUES ('p1','one',$1)", [hashToken("tok")]);
      await t.pool.query("INSERT INTO agent (id, pool_id, source, config) VALUES ('ga','p1','cloud',$1)", [JSON.stringify(agent("ga").config)]);
      const srv = createApi({ db: t.pool });
      await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
      try {
        const r = await fetch(`http://127.0.0.1:${(srv.address() as AddressInfo).port}/v1/roster`, { headers: { authorization: "Bearer tok" } });
        const text = await r.text();
        expect(text).toContain("slack-a:BOT");
        expect(text).not.toMatch(/xox[bap]-|xapp-/);
      } finally {
        srv.closeAllConnections();
        srv.close();
      }
    } finally {
      await t.drop();
    }
  });

  it("the code of runtime-api opens the secrets directory only for the Slack receiver (channels/inbound.ts), nowhere else", () => {
    const root = path.join(__dirname, "..");
    for (const sub of ["api", "db", "cloud", "queue", "jobs", "runs", "gateway"]) {
      for (const f of fs.readdirSync(path.join(root, sub)).filter((n) => n.endsWith(".ts") && !n.endsWith(".test.ts"))) {
        const text = fs.readFileSync(path.join(root, sub, f), "utf8");
        expect(text, `${sub}/${f}`).not.toMatch(/readMountedSecret|TONOMAN_SECRETS_DIR|etc.tonoman.secrets/);
      }
    }
  });
});
