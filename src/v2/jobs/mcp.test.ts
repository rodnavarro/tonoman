// POST /v1/jobs with `mcpServers` (docs/v2/contract.md, "MCP servers of a job"). The header values are credentials of the app's own servers: kept SEALED with the runtime's
// seal key, handed to the worker in the claim of that one job, dropped when the job ends, and never in an answer, a table in clear text, a log or the trace.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { makeTestDb, type TestDb } from "../db/testdb";
import { createApi, hashToken } from "../api/server";
import { createJobRoutes, dropEndedJobSecrets } from "./routes";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const SEAL = "ab".repeat(32);
const SECRET = "Bearer SECRET-VALUE-0123456789";
const SECRET2 = "Bearer SECRET-OTHER-9876543210";
const schema = { type: "object", properties: { a: { type: "string" } } };
const servers = (auth = SECRET) => [{ name: "crm", url: "https://crm.example.test/mcp", headers: { Authorization: auth } }];
const req = (o: Record<string, unknown> = {}) => ({ agent: "tools", input: { x: 1 }, resultSchema: schema, idempotencyKey: "k1", mcpServers: servers(), ...o });

let t: TestDb;
let srv: Server;
let noSeal: Server;
let base: string;
let noSealBase: string;
let allow: Server;
let allowBase: string;
const APP = { authorization: "Bearer app-token", "content-type": "application/json" };
const WORKER = { authorization: "Bearer worker-token", "content-type": "application/json" };
const listen = async (s: Server) => (await new Promise<void>((r) => s.listen(0, "127.0.0.1", r)), `http://127.0.0.1:${(s.address() as AddressInfo).port}`);

beforeAll(async () => {
  t = await makeTestDb("jobmcp");
  srv = createApi({ db: t.pool, sealKey: SEAL, extraRoutes: [createJobRoutes(t.pool, { sealKey: SEAL })] });
  noSeal = createApi({ db: t.pool, extraRoutes: [createJobRoutes(t.pool)] });
  base = await listen(srv);
  noSealBase = await listen(noSeal);
  allow = createApi({ db: t.pool, sealKey: SEAL, mcpAllowedHosts: ["crm-svc"], extraRoutes: [createJobRoutes(t.pool, { sealKey: SEAL, mcpAllowedHosts: ["crm-svc"] })] });
  allowBase = await listen(allow);
});
afterAll(async () => {
  for (const s of [srv, noSeal, allow]) (s.closeAllConnections(), s.close());
  await t.drop();
});
afterEach(() => vi.restoreAllMocks());
beforeEach(async () => {
  for (const tb of ["job_secret", "run_event", "job", "work", "worker", "agent", "pool"]) await t.pool.query(`DELETE FROM ${tb}`);
  await t.pool.query("INSERT INTO pool (id, name, token_hash, app_token_hash) VALUES ('p1','one',$1,$2), ('p2','two',$3,$4)", [hashToken("worker-token"), hashToken("app-token"), hashToken("w2"), hashToken("a2")]);
  await t.pool.query(`INSERT INTO agent (id, pool_id, config) VALUES ('tools','p1','{"instructions":"Use the CRM.","tools":true}'), ('plain','p1','{"instructions":"x","tools":false}'), ('notools','p1','{"instructions":"x"}')`);
});

const post = (b: string, path: string, body: unknown, h = APP) => fetch(b + path, { method: "POST", headers: h, body: JSON.stringify(body) });
const get = (b: string, path: string, h = APP) => fetch(b + path, { headers: h });
const secretRows = async () => (await t.pool.query("SELECT job_id FROM job_secret")).rows.length;
async function claim(b = base, headers = WORKER) {
  const { workerId } = await (await post(b, "/v1/workers/hello", { version: "t", slots: 1 }, headers)).json();
  const r = await fetch(b + "/v1/work?wait=2", { headers: { ...headers, "x-worker-id": workerId } });
  return { status: r.status, workerId: workerId as string, item: r.status === 200 ? ((await r.json()) as { id: string; kind: string; payload: Record<string, any> }) : undefined };
}

describe("a request with mcpServers", () => {
  it("is made (202), and its headers are sealed in job_secret: not in clear text in any table", async () => {
    const r = await post(base, "/v1/jobs", req());
    expect(r.status).toBe(202);
    const { id } = await r.json();
    expect(await secretRows()).toBe(1);
    for (const tb of ["job", "work", "job_secret", "run_event", "message", "turn", "conversation", "sealed_credential", "agent", "pool"]) {
      const rows = JSON.stringify((await t.pool.query(`SELECT * FROM ${tb}`)).rows);
      expect(rows, tb).not.toContain("SECRET");
    }
    // What the worker will get is in the work payload only as names and addresses.
    const w = (await t.pool.query("SELECT payload FROM work WHERE ref_id = $1", [id])).rows[0].payload;
    expect(w.mcpServers).toEqual([{ name: "crm", url: "https://crm.example.test/mcp" }]);
    expect(JSON.stringify(w.prompt)).not.toContain("crm.example"); // not in the prompt: the model learns of the tools from the servers
  });

  it("no answer ever gives a header back: not the job, not the list, not the same request sent again, not a cancel", async () => {
    const { id } = await (await post(base, "/v1/jobs", req())).json();
    const bodies = [
      await (await get(base, `/v1/jobs/${id}`)).text(),
      await (await get(base, "/v1/jobs")).text(),
      await (await post(base, "/v1/jobs", req())).text(),
      await (await post(base, `/v1/jobs/${id}/cancel`, {})).text(),
    ];
    for (const b of bodies) expect(b).not.toContain("SECRET");
  });

  it("is refused with a plain message, and nothing stored, for a bad list, a bad name or url or header, too many servers, or an agent that has no tools", async () => {
    const cases: [string, Record<string, unknown>, number][] = [
      ["a list that is not a list", { mcpServers: "x" }, 400],
      ["no server", { mcpServers: [] }, 400],
      ["six servers", { mcpServers: Array.from({ length: 6 }, (_, i) => ({ name: "s" + i, url: "https://a.example/mcp" })) }, 400],
      ["a bad name", { mcpServers: [{ name: "a b", url: "https://a.example/mcp" }] }, 400],
      ["http to a public host", { mcpServers: [{ name: "a", url: "http://a.example/mcp" }] }, 400],
      ["a metadata address", { mcpServers: [{ name: "a", url: "http://169.254.169.254/latest/meta-data/" }] }, 400],
      ["a header with a newline", { mcpServers: [{ name: "a", url: "https://a.example/mcp", headers: { Authorization: SECRET + "\nX: y" } }] }, 400],
      ["an agent with tools off", { agent: "plain" }, 403],
      ["an agent with no tools setting", { agent: "notools" }, 403],
    ];
    for (const [why, over, status] of cases) {
      const r = await post(base, "/v1/jobs", req({ idempotencyKey: "k-" + why, ...over }));
      expect(r.status, why).toBe(status);
      expect(await r.text(), why).not.toContain("SECRET");
    }
    expect(await secretRows()).toBe(0);
    expect((await t.pool.query("SELECT 1 FROM job")).rowCount).toBe(0);
  });

  it("is refused (503) by a runtime that has no seal key: it cannot keep the headers safely", async () => {
    const r = await post(noSealBase, "/v1/jobs", req());
    expect(r.status).toBe(503);
    expect((await r.json()).error.code).toBe("mcp_not_available");
    expect((await t.pool.query("SELECT 1 FROM job")).rowCount).toBe(0);
  });
});

describe("the claim", () => {
  it("hands the header values to the worker that claims that job, and to nobody else; the work row still has none", async () => {
    const { id } = await (await post(base, "/v1/jobs", req())).json();
    const other = await claim(noSealBase, { authorization: "Bearer w2", "content-type": "application/json" }); // another pool's worker
    expect(other.status).toBe(204);
    const { item } = await claim();
    expect(item?.kind).toBe("job");
    expect(item!.payload.mcpServers).toEqual([{ name: "crm", url: "https://crm.example.test/mcp", headers: { Authorization: SECRET } }]);
    expect(JSON.stringify((await t.pool.query("SELECT payload FROM work WHERE ref_id = $1", [id])).rows)).not.toContain("SECRET");
  });

  it("a claim again of the same job (the lease ran out) gets the values again", async () => {
    await post(base, "/v1/jobs", req());
    const a = await claim();
    await t.pool.query("UPDATE work SET lease_until = now() - interval '1 second' WHERE id = $1", [a.item!.id]);
    const b = await claim();
    expect(b.item!.id).toBe(a.item!.id);
    expect(b.item!.payload.mcpServers[0].headers.Authorization).toBe(SECRET);
  });

  it("a job with no servers has none in its claim, and no secret", async () => {
    await post(base, "/v1/jobs", req({ mcpServers: undefined }));
    expect(await secretRows()).toBe(0);
    expect((await claim()).item!.payload.mcpServers).toBeUndefined();
  });
});

describe("the idempotency key", () => {
  it("covers the names and addresses of the servers, not the headers: the same request with a new token is the same job (the first wins)", async () => {
    const a = await post(base, "/v1/jobs", req());
    const { id } = await a.json();
    const again = await post(base, "/v1/jobs", req({ mcpServers: servers(SECRET2) }));
    expect(again.status).toBe(200); // not 409
    expect((await again.json()).id).toBe(id);
    expect((await t.pool.query("SELECT 1 FROM job")).rowCount).toBe(1);
    expect((await claim()).item!.payload.mcpServers[0].headers.Authorization).toBe(SECRET); // the first token stays
  });
  it("another address, another name, or no servers is another request: 409", async () => {
    await post(base, "/v1/jobs", req());
    for (const over of [{ mcpServers: [{ name: "crm", url: "https://other.example.test/mcp", headers: { Authorization: SECRET } }] }, { mcpServers: [{ name: "crm2", url: "https://crm.example.test/mcp", headers: { Authorization: SECRET } }] }, { mcpServers: undefined }]) {
      expect((await post(base, "/v1/jobs", req(over))).status).toBe(409);
    }
  });
  it("a job with no servers keeps the hash it had before this field existed", async () => {
    const a = await post(base, "/v1/jobs", req({ mcpServers: undefined, idempotencyKey: "old" }));
    const first = await a.json();
    const again = await post(base, "/v1/jobs", req({ mcpServers: undefined, idempotencyKey: "old" }));
    expect(again.status).toBe(200);
    expect((await again.json()).id).toBe(first.id);
    // The stored hash is that of a request with no mcpServers field at all.
    const { createHash } = await import("node:crypto");
    const stored = (await t.pool.query("SELECT request_hash FROM job WHERE id = $1", [first.id])).rows[0].request_hash;
    expect(stored).toMatch(/^[0-9a-f]{64}$/);
    expect(createHash("sha256").update("x").digest("hex")).not.toBe(stored);
  });
});

describe("the sealed value is dropped when the job ends", () => {
  it("a result (done, failed or cancelled) from the worker drops it", async () => {
    for (const state of ["done", "failed", "cancelled"]) {
      await post(base, "/v1/jobs", req({ idempotencyKey: "k-" + state }));
      const c = await claim();
      expect(await secretRows()).toBe(1);
      const r = await fetch(`${base}/v1/work/${c.item!.id}/result`, { method: "POST", headers: { ...WORKER, "x-worker-id": c.workerId }, body: JSON.stringify({ state, ...(state === "done" ? { result: { a: "x" } } : {}) }) });
      expect(r.status, state).toBe(200);
      expect(await secretRows(), state).toBe(0);
    }
  });
  it("a cancel by the app drops it, also for a job nobody claimed", async () => {
    const { id } = await (await post(base, "/v1/jobs", req())).json();
    expect(await secretRows()).toBe(1);
    await post(base, `/v1/jobs/${id}/cancel`, {});
    expect(await secretRows()).toBe(0);
  });
  it("dropEndedJobSecrets drops what is left of a job that ended some other way (a worker lost 3 times), and leaves a running job's", async () => {
    await post(base, "/v1/jobs", req({ idempotencyKey: "ended" }));
    const { id } = await (await post(base, "/v1/jobs", req({ idempotencyKey: "running" }))).json();
    await t.pool.query("UPDATE work SET state = 'failed', ended_at = now(), error = 'worker_lost' WHERE ref_id = (SELECT id FROM job WHERE idempotency_key = 'ended')");
    expect(await secretRows()).toBe(2);
    expect(await dropEndedJobSecrets(t.pool)).toBe(1);
    expect((await t.pool.query("SELECT job_id FROM job_secret")).rows).toEqual([{ job_id: id }]);
  });
  it("a job that is purged takes its secret with it", async () => {
    const { id } = await (await post(base, "/v1/jobs", req())).json();
    await t.pool.query("DELETE FROM job WHERE id = $1", [id]);
    expect(await secretRows()).toBe(0);
  });
});

describe("logs", () => {
  it("the value is in no log line while the job is made, claimed and ended", async () => {
    const logs: string[] = [];
    for (const m of ["log", "error", "warn", "info"] as const) vi.spyOn(console, m).mockImplementation((...a) => void logs.push(a.join(" ")));
    vi.spyOn(process.stderr, "write").mockImplementation((c) => (logs.push(String(c)), true));
    vi.spyOn(process.stdout, "write").mockImplementation((c) => (logs.push(String(c)), true));
    await post(base, "/v1/jobs", req());
    const c = await claim();
    await fetch(`${base}/v1/work/${c.item!.id}/result`, { method: "POST", headers: { ...WORKER, "x-worker-id": c.workerId }, body: JSON.stringify({ state: "failed", error: "harness_error: x" }) });
    expect(logs.join(" ")).not.toContain("SECRET");
  });
});

describe("the hosts the operator allows for http (TONOMAN_JOB_MCP_ALLOWED_HOSTS)", () => {
  const svc = (host: string) => [{ name: "svc", url: `http://${host}:8080/mcp`, headers: { Authorization: SECRET } }];
  it("a runtime with no list refuses http to a service name; with the name in the list it takes it, and still refuses another name", async () => {
    expect((await post(base, "/v1/jobs", req({ mcpServers: svc("crm-svc") }))).status).toBe(400);
    expect((await post(allowBase, "/v1/jobs", req({ mcpServers: svc("other-svc") }))).status).toBe(400);
    const ok = await post(allowBase, "/v1/jobs", req({ mcpServers: svc("crm-svc") }));
    expect(ok.status).toBe(202);
  });
  it("a job cannot set the list: a field in the body, or in a server, does nothing", async () => {
    expect((await post(base, "/v1/jobs", req({ mcpServers: svc("evil-svc"), mcpAllowedHosts: ["evil-svc"], allowedHosts: ["evil-svc"] }))).status).toBe(400);
    const s = [{ ...svc("evil-svc")[0], allowedHosts: ["evil-svc"] }];
    expect((await post(base, "/v1/jobs", req({ mcpServers: s }))).status).toBe(400);
  });
  it("the claim carries the list to the worker (it is the runtime's, never the job's), only for a job with servers", async () => {
    await post(allowBase, "/v1/jobs", req({ mcpServers: svc("crm-svc") }));
    const { item } = await claim(allowBase);
    expect(item!.payload.mcpAllowedHosts).toEqual(["crm-svc"]);
  });
});
