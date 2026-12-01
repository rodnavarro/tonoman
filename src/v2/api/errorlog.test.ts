// A request that fails inside runtime-api answers `500 internal error` (the person at the other end learns nothing), so the cause must be in the runtime's own log: one line with the method,
// the shape of the route (no ids), the error's name and the start of its message. Never the request body, the token, or a header.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { makeTestDb, type TestDb } from "../db/testdb";
import { createApi, hashToken } from "./server";

let t: TestDb;
let srv: Server;
let base: string;
let lines: string[] = [];
beforeAll(async () => {
  t = await makeTestDb("errorlog");
  srv = createApi({
    db: t.pool,
    extraRoutes: [
      async (req) => {
        if (req.url?.startsWith("/v1/boom/")) {
          const e = new Error("deadline exceeded " + "x".repeat(500));
          e.name = "DbTimeout";
          throw e;
        }
        return null;
      },
    ],
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
});
afterAll(async () => {
  srv.closeAllConnections();
  srv.close();
  await t.drop();
});
beforeEach(async () => {
  lines = [];
  vi.spyOn(process.stderr, "write").mockImplementation(((s: unknown) => (lines.push(String(s)), true)) as never);
  await t.pool.query("DELETE FROM pool");
  await t.pool.query("INSERT INTO pool (id, name, token_hash, app_token_hash) VALUES ('p1','one',$1,$2)", [hashToken("w"), hashToken("app-token")]);
});
afterEach(() => vi.restoreAllMocks());

describe("a request that fails inside runtime-api", () => {
  it("answers 500 internal error, and the log line says what failed: method, route shape without ids, error name, the start of the message; no body, no token", async () => {
    const r = await fetch(base + "/v1/boom/123e4567-e89b-42d3-a456-426614174000/step", { method: "POST", headers: { authorization: "Bearer app-token", "content-type": "application/json" }, body: JSON.stringify({ secretField: "BODY-SECRET-VALUE" }) });
    expect(r.status).toBe(500);
    expect(await r.json()).toMatchObject({ error: { message: "internal error" } });
    const line = lines.join("").split("\n").find((l) => l.startsWith("api error:"))!;
    expect(line).toContain("POST /v1/boom/:id/step");
    expect(line).toContain("DbTimeout");
    expect(line).toContain("deadline exceeded");
    expect(line.split("\n")[0].length).toBeLessThan(400); // the message is cut
    const all = lines.join("");
    expect(all).not.toContain("BODY-SECRET-VALUE");
    expect(all).not.toContain("app-token");
    expect(all).not.toContain("123e4567-e89b-42d3-a456-426614174000");
  });
  it("the query string of the request is never in the log line", async () => {
    await fetch(base + "/v1/boom/123e4567-e89b-42d3-a456-426614174000/step?token=QUERY-SECRET&x=1", { method: "POST", headers: { authorization: "Bearer app-token", "content-type": "application/json" }, body: "{}" });
    const all = lines.join("");
    expect(all).toContain("api error: POST /v1/boom/:id/step ");
    expect(all).not.toContain("QUERY-SECRET");
    expect(all).not.toContain("?");
  });
  it("a request that is refused (413, 401) is not an error of the runtime: no log line", async () => {
    await fetch(base + "/v1/jobs", { method: "POST", headers: { authorization: "Bearer wrong" }, body: "{}" });
    expect(lines.join("")).not.toContain("api error:");
  });
});
