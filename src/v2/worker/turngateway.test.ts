// A Hub or channel turn goes through runtime-api's gateway when the operator chose it (TONOMAN_INFERENCE=bedrock|anthropic).
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { makeTestDb, type TestDb } from "../db/testdb";
import { createApi, hashToken } from "../api/server";
import { createRunRoutes } from "../runs/routes";
import { ApiClient } from "./client";
import { runWorkerLoop } from "./loop";
import { makeHandler } from "./main";
import type { TurnRuntime } from "./turns";
import { Runner } from "../../harness/claudecode";
import { currentHarnessEnv, withHarnessEnv } from "../../harness/turnharnessenv";
import { configFromRoster } from "./runtime";
import { harnessEnvFor, gatewayServesLogins } from "./harnessenv";
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const MODEL = "us.anthropic.claude-haiku-4-5-20251001-v1:0";
let t: TestDb;
let srv: Server;
let base: string;
const WORKER = "worker-token";
const H = { authorization: `Bearer ${WORKER}`, "content-type": "application/json" };
const listen = async (s: Server) => {
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
};

beforeAll(async () => {
  t = await makeTestDb("turngateway");
  srv = createApi({ db: t.pool, gatewaySecret: "gw-secret", defaultModel: MODEL, extraRoutes: [createRunRoutes(t.pool)] });
  base = await listen(srv);
});
afterAll(async () => {
  srv.closeAllConnections();
  srv.close();
  await t.drop();
});
beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  for (const tb of ["run_event", "message", "turn", "work", "conversation", "worker", "agent", "pool"]) await t.pool.query(`DELETE FROM ${tb}`);
  await t.pool.query("INSERT INTO pool (id, name, token_hash, app_token_hash) VALUES ('p1','one',$1,$2)", [hashToken(WORKER), hashToken("app-token")]);
  await t.pool.query(`INSERT INTO agent (id, pool_id, config) VALUES ('bot','p1','{"instructions":"x","config":{"channel":"slack"}}')`);
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(f: () => Promise<boolean>, ms = 15_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await f()) return;
    await sleep(50);
  }
  throw new Error("timed out waiting");
}
const send = (url = base) => fetch(url + "/v1/messages", { method: "POST", headers: H, body: JSON.stringify({ agent: "bot", conversation: "C1", channel: "slack", user: "U1", text: "hi" }) });
const ready = () => t.pool.query("UPDATE conversation SET ready_at = now() - interval '1 second'");
const turnState = async () => (await t.pool.query("SELECT state, error FROM turn ORDER BY created_at DESC LIMIT 1")).rows[0];

interface Seen { env?: Record<string, string>; ran: number }
function start(url: string, inference: "bedrock" | "anthropic" | "subscription", seen: Seen) {
  const rt: TurnRuntime = {
    admit: async () => ({ admitted: true }),
    runTurn: async () => void ((seen.env = currentHarnessEnv()), seen.ran++),
    postNotice: async () => {},
  };
  const ac = new AbortController();
  const done = runWorkerLoop({ client: new ApiClient(url, WORKER), slots: 2, version: "t", pollWaitSeconds: 1, handler: makeHandler({ inference, apiUrl: url }, rt) }, ac.signal);
  return async () => {
    ac.abort();
    await done;
  };
}

describe("a turn through the gateway", () => {
  it("gives the harness this item's gateway token, the gateway settings and the default model; no AWS credential", async () => {
    const seen: Seen = { ran: 0 };
    const stop = start(base, "bedrock", seen);
    await send();
    await ready();
    await until(async () => (await turnState())?.state === "done");
    const workId = (await t.pool.query("SELECT id FROM work WHERE kind = 'turn'")).rows[0].id as string;
    expect(seen.env).toMatchObject({
      CLAUDE_CODE_USE_BEDROCK: "1",
      CLAUDE_CODE_SKIP_BEDROCK_AUTH: "1",
      ANTHROPIC_BEDROCK_BASE_URL: `${base}/v1/llm/bedrock`,
      ANTHROPIC_MODEL: MODEL,
    });
    expect(seen.env!.ANTHROPIC_CUSTOM_HEADERS).toContain(`x-tonoman-gateway-token: ${workId}.`); // the token of THIS work item
    expect(Object.keys(seen.env!).filter((k) => /^AWS_(ACCESS|SECRET|SESSION)/.test(k))).toEqual([]);
    await stop();
  });
  it("the anthropic gateway gets its own address", async () => {
    const seen: Seen = { ran: 0 };
    const stop = start(base, "anthropic", seen);
    await send();
    await ready();
    await until(async () => (await turnState())?.state === "done");
    expect(seen.env).toMatchObject({ ANTHROPIC_BASE_URL: `${base}/v1/llm/anthropic` });
    await stop();
  });
  it("on the subscription the harness is given nothing: the Claude login of v1 is unchanged", async () => {
    const seen: Seen = { ran: 0 };
    const stop = start(base, "subscription", seen);
    await send();
    await ready();
    await until(async () => (await turnState())?.state === "done");
    expect(seen.ran).toBe(1);
    expect(seen.env).toBeUndefined();
    await stop();
  });
  it("a turn item with no gateway token fails and starts no turn (a runtime-api without a gateway secret)", async () => {
    const noGw = createApi({ db: t.pool, extraRoutes: [createRunRoutes(t.pool)] });
    const url = await listen(noGw);
    const seen: Seen = { ran: 0 };
    const stop = start(url, "bedrock", seen);
    await send(url);
    await ready();
    await until(async () => (await turnState())?.state === "failed");
    expect((await turnState()).error).toContain("no gateway token");
    expect(seen.ran).toBe(0);
    await stop();
    noGw.closeAllConnections();
    noGw.close();
  });
});

describe("the token is not copied", () => {
  it("harnessEnvFor puts it in the one header and nowhere else", () => {
    const env = harnessEnvFor({ inference: "bedrock", apiUrl: "http://api:8080", gatewayToken: "w.sig" });
    expect(Object.entries(env).filter(([, v]) => v.includes("w.sig")).map(([k]) => k)).toEqual(["ANTHROPIC_CUSTOM_HEADERS"]);
  });
});

describe("TONOMAN_GATEWAY_SERVES_LOGINS", () => {
  it("is off by default, and a gateway alone does not turn it on", () => {
    expect(gatewayServesLogins("bedrock", {})).toBe(false);
    expect(gatewayServesLogins("anthropic", { TONOMAN_GATEWAY_SERVES_LOGINS: "0" })).toBe(false);
  });
  it("is on only with the setting AND a gateway", () => {
    expect(gatewayServesLogins("bedrock", { TONOMAN_GATEWAY_SERVES_LOGINS: "1" })).toBe(true);
    expect(gatewayServesLogins("subscription", { TONOMAN_GATEWAY_SERVES_LOGINS: "1" })).toBe(false);
  });
});

describe("the login gate on the gateway", () => {
  const entry = { guid: "g1", name: "Sapien", channel: "slack", inference_mode: "per_user", inferenceMode: "per_user", authState: "unconfigured", inferenceProvider: "claude" };
  const rows = [{ id: "g1", pool_id: "p", config: entry, source: "cloud" }] as never;
  it("with TONOMAN_GATEWAY_SERVES_LOGINS an agent is shared and signed in, so the gate asks for no login", () => {
    const cfg = configFromRoster(rows, { servesLogins: true }).agents[0];
    expect(cfg.inference_mode).toBe("shared");
    expect(cfg.auth_state).toBe("ok");
  });
  it("without the setting the registry's own mode stays: a per-user agent still gets the login prompt (the v1 gate)", () => {
    const cfg = configFromRoster(rows, {}).agents[0];
    expect(cfg.inference_mode).toBe("per_user");
  });
});

describe.skipIf(process.platform === "win32")("the real Claude Code runner", () => {
  it("starts claude with the turn's gateway settings and without the worker's secrets; a run outside a turn has none", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "fakeclaude-"));
    const bin = path.join(dir, "claude");
    await fs.writeFile(
      bin,
      `#!/bin/sh
cat >/dev/null
printf '{"type":"result","subtype":"success","is_error":false,"result":"%s|%s|%s","total_cost_usd":0}\\n' "$ANTHROPIC_BEDROCK_BASE_URL" "$ANTHROPIC_CUSTOM_HEADERS" "\${AWS_SECRET_ACCESS_KEY:-none}"
`,
      { mode: 0o755 },
    );
    process.env.AWS_SECRET_ACCESS_KEY = "aws-secret";
    try {
      const runner = new Runner({ local: true, backend: "bedrock", closedShell: true, bin });
      const text = async () => {
        let out = "";
        for await (const e of runner.run({ prompt: "p", sessionId: "s1", cwd: dir } as never)) if ((e as { kind: string }).kind === "done") out = (e as unknown as { final: string }).final;
        return out;
      };
      const env = harnessEnvFor({ inference: "bedrock", apiUrl: "http://api:8080", gatewayToken: "w1.sig" });
      expect(await withHarnessEnv(env, text)).toBe("http://api:8080/v1/llm/bedrock|x-tonoman-gateway-token: w1.sig|none");
      expect(await text()).toBe("||none"); // v1: nothing given
    } finally {
      delete process.env.AWS_SECRET_ACCESS_KEY;
    }
  });
});
