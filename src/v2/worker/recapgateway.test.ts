// The transcription leg of the Plaud recap through the REAL gateway of runtime-api (docs/v2/contract.md, "Model servers through the gateway"): the worker's provider `gateway:whisper`, the gateway's token check,
// the forward to the whisper fake (tools/v2-fakes/whisper-fake.mjs, a separate process), and the row that the gateway records for the work item. No key is held by the worker; the upstream has none.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AddressInfo } from "node:net";
import { createGateway, issueToken } from "../gateway/gateway";
import type { CallRecord } from "../gateway/openai";
import { transcribeWith } from "../../worker/inference";
import { withGateway } from "../../worker/gatewayctx";

const SECRET = "recap-test-secret";
let whisper: ChildProcess;
let server: Server;
let api = "";
const rows: CallRecord[] = [];

beforeAll(async () => {
  whisper = spawn(process.execPath, [path.join(process.cwd(), "tools", "v2-fakes", "whisper-fake.mjs")], { env: { ...process.env, PORT: "8482", HOST: "127.0.0.1" }, stdio: ["ignore", "ignore", "pipe"] });
  await new Promise<void>((ok, no) => {
    whisper.stderr!.on("data", (d) => String(d).toLowerCase().includes("listening") && ok());
    setTimeout(() => no(new Error("whisper fake did not start")), 8000);
  });
  const handle = createGateway({
    secret: SECRET,
    openai: { upstreams: { whisper: { url: "http://127.0.0.1:8482/v1" } } },
    record: async (c) => void rows.push(c),
    whoOf: async () => ({ agent: "g-recap" }),
  });
  server = createServer(async (req, res) => {
    if (!(await handle(req, res))) (res.writeHead(404), res.end());
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  whisper.kill();
  server.closeAllConnections();
  server.close();
});

async function audio() {
  const f = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "recapgw-")), "chunk.flac");
  await fs.writeFile(f, Buffer.from([102, 76, 97, 67, 0, 0, 0, 0]));
  return f;
}

describe("the recap's transcription through the gateway", () => {
  it("a `gateway:whisper` provider with the work item's gateway token is transcribed by the upstream, and the gateway records the call for that work item, with no key anywhere", async () => {
    rows.length = 0;
    const token = issueToken(SECRET, "recap-work-1");
    const out = await withGateway({ api, token }, async () => transcribeWith([{ name: "whisper", baseUrl: "gateway:whisper", model: "whisper-1" }], await audio(), "Plaud, Tonoman"));
    expect(out.value.length).toBeGreaterThan(5); // the fake's fixed text
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ upstream: "whisper", path: "/audio/transcriptions", status: 200, workId: "recap-work-1", agentId: "g-recap" });
    expect(JSON.stringify(rows[0])).not.toContain(token);
  });
  it("a work item's token that the gateway did not sign, and a call with no work item, are refused and nothing is transcribed", async () => {
    rows.length = 0;
    const forged = "recap-work-2.deadbeef";
    await expect(withGateway({ api, token: forged }, async () => transcribeWith([{ name: "whisper", baseUrl: "gateway:whisper", model: "whisper-1" }], await audio(), ""))).rejects.toThrow();
    await expect(transcribeWith([{ name: "whisper", baseUrl: "gateway:whisper", model: "whisper-1" }], await audio(), "")).rejects.toThrow(/gateway/i);
    expect(rows.filter((r) => r.status === 200)).toHaveLength(0);
  });
});
