// The Plaud recap flow on v2, with fakes (#392): a fake Plaud API, the real poll body, the real activities, the real
// runtime-api on a real Postgres, and a scripted "agent" that closes the Skill record the way the file tool does.
// What it does NOT prove: the transcription on whisper, and the harness running the Skill's tools. Those need the real stack.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import * as http from "node:http";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

// The token volume is read when the modules load, so it is set before any import of them.
const home = vi.hoisted(() => {
  const fsx = require("node:fs") as typeof import("node:fs");
  const osx = require("node:os") as typeof import("node:os");
  const pathx = require("node:path") as typeof import("node:path");
  const dir = fsx.mkdtempSync(pathx.join(osx.tmpdir(), "plaudflow-"));
  process.env.TONOMAN_STATE_ROOT = dir;
  return dir;
});

import { makeTestDb, type TestDb } from "../db/testdb";
import { createApi, hashToken } from "../api/server";
import { ApiClient } from "./client";
import { runtimeSkillRun } from "./skillrecord";
import { makeSkillEnv } from "./skills";

let plaud: Server;
const plaudState: { files: object[]; expired: boolean } = { files: [], expired: false };
let t: TestDb;
let srv: Server;
let client: ApiClient;
const AGENT = "rodii";
const REC = { id: "rec-abc", name: "Weekly sync", start_at: "2026-11-29T15:00:00Z", duration: 600_000 };

beforeAll(async () => {
  plaud = http.createServer((_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(plaudState.expired ? { status: -419, msg: "workspace token expired" } : { data: plaudState.files }));
  });
  await new Promise<void>((r) => plaud.listen(0, "127.0.0.1", r));
  process.env.PLAUD_API_BASE = `http://127.0.0.1:${(plaud.address() as AddressInfo).port}`;
  t = await makeTestDb("plaudflow");
  srv = createApi({ db: t.pool });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  client = new ApiClient(`http://127.0.0.1:${(srv.address() as AddressInfo).port}`, "worker-a");
});
afterAll(async () => {
  plaud.closeAllConnections();
  plaud.close();
  srv.closeAllConnections();
  srv.close();
  await t.drop();
  fs.rmSync(home, { recursive: true, force: true });
});

let brain: string;
let said: string[];
let asked: string[];
let closeOnAsk: boolean;
beforeEach(async () => {
  for (const tb of ["skill_record", "skill_run", "work", "agent", "pool"]) await t.pool.query(`DELETE FROM ${tb}`);
  await t.pool.query("INSERT INTO pool (id, name, token_hash) VALUES ('pa','A',$1)", [hashToken("worker-a")]);
  await t.pool.query(`INSERT INTO agent (id, pool_id, config) VALUES ('${AGENT}','pa','{"instructions":"x"}')`);
  plaudState.files = [REC];
  plaudState.expired = false;
  brain = fs.mkdtempSync(path.join(os.tmpdir(), "brain-"));
  said = [];
  asked = [];
  closeOnAsk = true;
  const tok = path.join(home, "plaud", AGENT, ".plaud");
  fs.mkdirSync(tok, { recursive: true });
  fs.writeFileSync(path.join(tok, "tokens.json"), JSON.stringify({ access_token: "fake-access" }));
});

async function build() {
  // Imported here: the Plaud base is read when plaudapi loads, after beforeAll has set it.
  const { makeActivities } = await import("../../worker/activities");
  const { plaudPollBody, runSkillBody } = await import("../../worker/skillbody");
  const { recordingKey } = await import("../../worker/recordingkey");
  const deps = {
    voice: () => ({ creds: { tokenJson: "", cliAgent: AGENT }, brainDir: brain, floorMs: 0, notifyUser: "U1", skill: { name: "meeting-recap", version: 1 } }),
    skillRun: runtimeSkillRun(client),
    say: async (_a: string, _u: string, text: string) => void said.push(text),
    recapJob: async () => "recap this recording",
    // The scripted agent: it files the recap, and its file tool closes the record.
    ask: async (agent: string, _notify: string, text: string) => {
      asked.push(text);
      if (closeOnAsk) await client.closeSkillRecord({ agent, skill: "meeting-recap", itemKey: recordingKey(REC.id), status: "done", result: { summary: "filed at Meetings/2026-11-29-1500" } });
    },
  };
  const acts = makeActivities(deps as never);
  const rt = { skillActs: async () => acts, startSkillRun: (w: string, r: Record<string, unknown>) => client.startSkillRun(w, r) };
  const env = { ...makeSkillEnv(rt, acts, new AbortController().signal), sleep: async () => {} }; // the 30 s waits are not waited for
  return { env, plaudPollBody, runSkillBody, key: recordingKey(REC.id) };
}

const items = async () => (await t.pool.query("SELECT payload FROM work WHERE kind='skill_run' ORDER BY created_at")).rows.map((r) => r.payload as { body: string; input: Record<string, unknown> });
const record = async () => (await t.pool.query("SELECT status, attempts, error, result FROM skill_record")).rows[0];

describe("the Plaud recap flow on v2", () => {
  it("a new recording: the poll starts one run, the run asks the agent, the agent files it, the record is done", async () => {
    const { env, plaudPollBody, runSkillBody, key } = await build();
    await plaudPollBody(env, { agent: AGENT, notify: "U1" });
    const w = await items();
    expect(w).toHaveLength(1);
    expect(w[0]).toMatchObject({ body: "run-skill", input: { agent: AGENT, skill: "meeting-recap", itemKey: key, recordingId: "rec-abc", title: "Weekly sync", minutes: 10, notify: "U1" } });
    expect(said).toEqual([]); // the poll says nothing: the run says it, once

    await runSkillBody(env, w[0].input as never);
    expect(said).toEqual([expect.stringContaining("new recording")]);
    expect(said[0]).toContain("Weekly sync");
    expect(asked).toHaveLength(1);
    expect(await record()).toMatchObject({ status: "done", attempts: 1, result: { summary: "filed at Meetings/2026-11-29-1500" } });
  });

  it("the next tick does not run it again: the record says done", async () => {
    const { env, plaudPollBody, runSkillBody } = await build();
    await plaudPollBody(env, { agent: AGENT, notify: "U1" });
    await runSkillBody(env, (await items())[0].input as never);
    await t.pool.query("UPDATE work SET state = 'done' WHERE kind = 'skill_run'"); // the first run ended
    await plaudPollBody(env, { agent: AGENT, notify: "U1" });
    expect(await items()).toHaveLength(1);
    expect(asked).toHaveLength(1);
  });

  it("a run whose agent never files it fails with the reason, and the record says failed", async () => {
    closeOnAsk = false;
    const { env, plaudPollBody, runSkillBody } = await build();
    await plaudPollBody(env, { agent: AGENT, notify: "U1" });
    await expect(runSkillBody(env, (await items())[0].input as never)).rejects.toThrow(/did not file the recap/);
    expect(asked).toHaveLength(2); // asked, then nudged
    expect(await record()).toMatchObject({ status: "failed", error: expect.stringMatching(/did not file the recap/) });
  });

  it("a dead Plaud token fails the tick with the reason and tells the person, once a day", async () => {
    plaudState.expired = true;
    const { env, plaudPollBody } = await build();
    await expect(plaudPollBody(env, { agent: AGENT, notify: "U1" })).rejects.toThrow(/Plaud credential has expired/);
    await expect(plaudPollBody(env, { agent: AGENT, notify: "U1" })).rejects.toThrow(/expired/);
    expect(said).toEqual([expect.stringContaining("I can't reach your Plaud account")]);
    expect(await items()).toHaveLength(0);
  });

  it("an agent with no connected Plaud account fails the tick and says so", async () => {
    fs.rmSync(path.join(home, "plaud", AGENT), { recursive: true, force: true });
    const { env, plaudPollBody } = await build();
    await expect(plaudPollBody(env, { agent: AGENT, notify: "U1" })).rejects.toThrow(/no connected account/);
    expect(said[0]).toContain("I can't reach your Plaud account");
  });
});
