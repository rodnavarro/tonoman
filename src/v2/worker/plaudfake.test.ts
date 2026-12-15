// The test-only fake of Plaud (tools/v2-fakes/plaud-fake.mjs) also serves the SIGN-IN: the authorize page, the token endpoint (authorization code with PKCE, and the rotating refresh) and the
// revoke call, so a browser test of the Hub's Plaud sign-in can run against it. Here it is driven the way the real client drives Plaud (src/worker/plaudauth.ts, plaudapi.ts).
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import * as path from "node:path";

const PORT = 8479;
const BASE = `http://127.0.0.1:${PORT}`;
const CLIENT_ID = "client_f9e0b214-c11f-434b-8b95-c4497d1feb81";
const REDIRECT = "http://localhost:8199/auth/callback";
const basic = `Basic ${Buffer.from(`${CLIENT_ID}:`).toString("base64")}`;
let child: ChildProcess;

beforeAll(async () => {
  child = spawn(process.execPath, [path.join(process.cwd(), "tools", "v2-fakes", "plaud-fake.mjs")], { env: { ...process.env, PORT: String(PORT), HOST: "127.0.0.1", STRICT_TOKENS: "1" }, stdio: ["ignore", "ignore", "pipe"] });
  await new Promise<void>((ok, no) => {
    child.stderr!.on("data", (d) => String(d).includes("listening") && ok());
    child.on("error", no);
    setTimeout(() => no(new Error("the fake did not start")), 8000);
  });
});
afterAll(() => void child.kill());

const form = (o: Record<string, string>) => new URLSearchParams(o);
const token = (body: Record<string, string>, auth = basic) =>
  fetch(`${BASE}/oauth/third-party/access-token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", authorization: auth }, body: form(body) });
const refresh = (refresh_token: string) =>
  fetch(`${BASE}/oauth/third-party/access-token/refresh`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", authorization: basic }, body: form({ grant_type: "refresh_token", refresh_token, client_id: CLIENT_ID }) });

/** begin: what the worker's `begin` builds, then the authorize step (the browser). Returns the code the person would copy. */
async function authorize() {
  const verifier = randomBytes(32).toString("base64url");
  const state = randomBytes(16).toString("base64url");
  const url = `${BASE}/platform/oauth?${new URLSearchParams({ client_id: CLIENT_ID, redirect_uri: REDIRECT, response_type: "code", code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", state })}`;
  const r = await fetch(url, { redirect: "manual" });
  const loc = new URL(r.headers.get("location") ?? "http://none/");
  return { r, verifier, state, code: loc.searchParams.get("code") ?? "", returnedState: loc.searchParams.get("state"), loc };
}
const exchange = (a: { code: string; verifier: string; state: string }, over: Record<string, string> = {}) =>
  token({ grant_type: "authorization_code", code: a.code, redirect_uri: REDIRECT, code_verifier: a.verifier, state: a.state, client_id: CLIENT_ID, ...over });
const files = (access: string) => fetch(`${BASE}/open/third-party/files/?page=1&page_size=10`, { headers: { authorization: `Bearer ${access}` } }).then((r) => r.json() as Promise<{ data?: unknown[]; status?: number }>);

describe("the fake Plaud sign-in", () => {
  it("authorize sends the browser to the fixed redirect with a code and the same state; the code is single use and bound to the PKCE verifier", async () => {
    const a = await authorize();
    expect(a.r.status).toBe(302);
    expect(a.loc.origin + a.loc.pathname).toBe(REDIRECT);
    expect(a.returnedState).toBe(a.state);
    expect(a.code).toMatch(/^fake-code-/);
    // a wrong verifier is refused and does not spend the code
    expect((await exchange(a, { code_verifier: "wrong" })).status).toBe(400);
    const ok = await exchange(a);
    expect(ok.status).toBe(200);
    const t = (await ok.json()) as { access_token: string; refresh_token: string; expires_in: number };
    expect(t.access_token).toMatch(/^fake-access-/);
    expect(t.refresh_token).toMatch(/^fake-refresh-/);
    expect(t.expires_in).toBe(86400);
    expect((await exchange(a)).status).toBe(400); // used
  });
  it("the token endpoint wants the form encoding and the client's Basic header; a different redirect or state is refused", async () => {
    const a = await authorize();
    const json = await fetch(`${BASE}/oauth/third-party/access-token`, { method: "POST", headers: { "content-type": "application/json", authorization: basic }, body: JSON.stringify({ grant_type: "authorization_code", code: a.code }) });
    expect(json.status).toBe(422); // as the real service
    // another redirect address, another state, and a wrong client header are each refused (and the code of the first attempt is not spent by a wrong request)
    const b = await authorize();
    expect((await exchange(b, { redirect_uri: "http://evil.example/cb" })).status).toBe(400);
    const c = await authorize();
    expect((await exchange(c, { state: "other" })).status).toBe(400);
    expect((await token({ grant_type: "authorization_code", code: "fake-code-nope", redirect_uri: REDIRECT, code_verifier: a.verifier, state: a.state, client_id: CLIENT_ID })).status).toBe(400);
    expect((await token({ grant_type: "authorization_code", code: c.code, redirect_uri: REDIRECT, code_verifier: c.verifier, state: c.state, client_id: CLIENT_ID }, "Basic bm9wZTo=")).status).toBe(401);
  });
  it("strict mode: the API accepts only a token that was issued and not revoked; refresh ROTATES (the old refresh token is dead); revoke ends the access token", async () => {
    const a = await authorize();
    const t1 = (await (await exchange(a)).json()) as { access_token: string; refresh_token: string };
    expect((await files(t1.access_token)).data).toBeTruthy();
    expect((await files("never-issued")).status).toBe(-401);
    const r = await refresh(t1.refresh_token);
    expect(r.status).toBe(200);
    const t2 = (await r.json()) as { access_token: string; refresh_token: string; expires_in: number };
    expect(t2.refresh_token).not.toBe(t1.refresh_token);
    expect(t2.expires_in).toBe(86400);
    expect((await refresh(t1.refresh_token)).status).toBe(400); // rotated away
    const rev = await fetch(`${BASE}/open/third-party/users/current/revoke`, { method: "POST", headers: { authorization: `Bearer ${t2.access_token}` } });
    expect(rev.status).toBe(200);
    expect((await files(t2.access_token)).status).toBe(-401);
    expect((await refresh(t2.refresh_token)).status).toBe(400); // revoked with it
  });
  it("authorize refuses a request that is not this client's PKCE authorization-code request", async () => {
    for (const q of [{ client_id: "other" }, { response_type: "token" }, { code_challenge_method: "plain" }, { redirect_uri: "http://evil.example/cb" }]) {
      const u = new URL(`${BASE}/platform/oauth`);
      for (const [k, v] of Object.entries({ client_id: CLIENT_ID, redirect_uri: REDIRECT, response_type: "code", code_challenge: "abc", code_challenge_method: "S256", state: "s", ...q })) u.searchParams.set(k, v);
      expect((await fetch(u, { redirect: "manual" })).status, JSON.stringify(q)).toBe(400);
    }
  });
});
