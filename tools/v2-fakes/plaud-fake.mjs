// TEST ONLY. NEVER RUN ON A SHARED NETWORK: the control routes below have no authentication.
// A fake of the Plaud third-party API, for the v2 recap proof (#392). No dependencies: `node plaud-fake.mjs`.
// Env: PORT (default 8400), HOST (default 127.0.0.1: this machine only; for a stack, the gateway address of the stack's network, or run it as a container in that network with the port unpublished; never 0.0.0.0 on a machine with a LAN), PUBLIC_URL (the address the worker uses, default http://localhost:<PORT>; it is put in the audio link).
//
// What the worker calls (src/worker/plaudapi.ts):
//   GET /open/third-party/files/?page=1&page_size=N  -> {data: [{id, name, start_at, duration}]}
//   GET /open/third-party/files/<id>                 -> {id, name, start_at, duration, presigned_url}
//   GET /audio/<id>.wav                              -> a 2-second tone (valid WAV, so ffmpeg can read it)
// Any bearer token is accepted, unless STRICT_TOKENS=1 (then only an access token that this fake issued and that is not revoked is).
// The SIGN-IN, as the real service answers it (src/worker/plaudauth.ts, plaudapi.ts); the worker/Cloud side points at it with PLAUD_AUTH_URL=<base>/platform/oauth,
// PLAUD_TOKEN_URL=<base>/oauth/third-party/access-token, PLAUD_REFRESH_URL=<TOKEN_URL>/refresh and PLAUD_API_BASE=<base>:
//   GET  /platform/oauth?client_id&redirect_uri&response_type=code&code_challenge&code_challenge_method=S256&state -> 302 to redirect_uri?code=fake-code-N&state=<state>
//   POST /oauth/third-party/access-token          (form, Basic <client_id>:) grant_type=authorization_code, code, redirect_uri, code_verifier, state, client_id
//                                                  -> {access_token, refresh_token, expires_in: 86400}; the code is single use and bound to the PKCE challenge
//   POST /oauth/third-party/access-token/refresh  (form, Basic) grant_type=refresh_token, refresh_token, client_id -> new tokens; the refresh token ROTATES (the old one is dead)
//   POST /open/third-party/users/current/revoke   (Bearer) ends that access token and its refresh token
// Control (for a test):
//   POST /__add      {id?, name?}   adds a recording that started just now
//   POST /__expire   {expired: bool} answers the API's "token expired" error (HTTP 200, status -419) while true
//   GET  /__state                   what it holds
import { createHash } from "node:crypto";
import * as http from "node:http";

const PORT = Number(process.env.PORT ?? 8400);
const HOST = process.env.HOST || "127.0.0.1"; // a blank HOST (an empty line in a compose file) is the default too, never every interface
const PUBLIC = (process.env.PUBLIC_URL ?? `http://localhost:${PORT}`).replace(/\/+$/, "");
const files = [{ id: "fake-rec-1", name: "Weekly sync (fake)", start_at: new Date(Date.now() - 2 * 60_000).toISOString().replace("Z", ""), duration: 31_000 }];
let expired = false;
const STRICT = process.env.STRICT_TOKENS === "1";
const CLIENT_ID = process.env.PLAUD_CLI_CLIENT_ID ?? "client_f9e0b214-c11f-434b-8b95-c4497d1feb81";
const REDIRECT_URI = "http://localhost:8199/auth/callback";
/** code -> the request it was made for */
const codes = new Map();
/** access token -> { refresh } ; refresh token -> access token (only the current one of each pair is alive) */
const access = new Map();
const refreshes = new Map();
let counter = 0;
const issue = () => {
  counter++;
  const a = `fake-access-${counter}`;
  const r = `fake-refresh-${counter}`;
  access.set(a, { refresh: r });
  refreshes.set(r, a);
  return { access_token: a, refresh_token: r, expires_in: 86400, token_type: "Bearer" };
};
const basicOk = (req) => Buffer.from(String(req.headers.authorization ?? "").replace(/^Basic /, ""), "base64").toString() === `${CLIENT_ID}:`;
const readForm = async (req) => {
  let s = "";
  for await (const c of req) s += c;
  return new URLSearchParams(s);
};

/** A 2-second 440 Hz tone, 16 kHz mono PCM, as a WAV. */
function wav() {
  const rate = 16000, n = rate * 2, data = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) data.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 8000), i * 2);
  const h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + data.length, 4); h.write("WAVEfmt ", 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22); h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write("data", 36); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}
const clip = wav();

const send = (res, status, body, type = "application/json") => {
  res.writeHead(status, { "content-type": type });
  res.end(Buffer.isBuffer(body) ? body : JSON.stringify(body));
};
/** The JSON body, or `null` when it is not JSON. */
const readJson = async (req) => {
  let s = "";
  for await (const c of req) s += c;
  try {
    return s ? JSON.parse(s) : {};
  } catch {
    return null;
  }
};

http
  .createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", PUBLIC);
    const p = u.pathname;
    if (req.method === "POST" && p === "/__add") {
      const b = await readJson(req);
      if (!b) return send(res, 400, { error: "bad json" });
      files.unshift({ id: b.id ?? `fake-rec-${files.length + 1}`, name: b.name ?? "Another meeting (fake)", start_at: new Date().toISOString().replace("Z", ""), duration: 31_000 });
      return send(res, 200, { files: files.length });
    }
    if (req.method === "POST" && p === "/__expire") {
      const b = await readJson(req);
      if (!b) return send(res, 400, { error: "bad json" });
      expired = b.expired !== false;
      return send(res, 200, { expired });
    }
    if (p === "/__state") return send(res, 200, { expired, files, tokens: access.size, refreshes: refreshes.size });
    if (req.method === "GET" && p === "/platform/oauth") {
      const q = u.searchParams;
      const bad = q.get("client_id") !== CLIENT_ID || q.get("response_type") !== "code" || q.get("code_challenge_method") !== "S256" || q.get("redirect_uri") !== REDIRECT_URI || !q.get("code_challenge") || !q.get("state");
      if (bad) return send(res, 400, { error: "invalid_request" });
      const code = `fake-code-${++counter}`;
      codes.set(code, { challenge: q.get("code_challenge"), state: q.get("state"), used: false });
      res.writeHead(302, { location: `${REDIRECT_URI}?code=${code}&state=${encodeURIComponent(q.get("state"))}` });
      return res.end();
    }
    if (req.method === "POST" && (p === "/oauth/third-party/access-token" || p === "/oauth/third-party/access-token/refresh")) {
      // As the real service: the form encoding is required (JSON answers 422), and the client authenticates with Basic <client_id>:.
      if (!String(req.headers["content-type"] ?? "").startsWith("application/x-www-form-urlencoded")) return send(res, 422, { detail: [{ msg: "field required" }] });
      if (!basicOk(req)) return send(res, 401, { error: "invalid_client" });
      const f = await readForm(req);
      if (p.endsWith("/refresh")) {
        const r = f.get("refresh_token") ?? "";
        const a = refreshes.get(r);
        if (f.get("grant_type") !== "refresh_token" || !a) return send(res, 400, { error: "invalid_grant" });
        refreshes.delete(r);
        access.delete(a);
        return send(res, 200, issue());
      }
      const c = codes.get(f.get("code") ?? "");
      const verifierOk = c && createHash("sha256").update(f.get("code_verifier") ?? "").digest("base64url") === c.challenge;
      if (f.get("grant_type") !== "authorization_code" || !c || c.used || !verifierOk || f.get("redirect_uri") !== REDIRECT_URI || f.get("state") !== c.state) return send(res, 400, { error: "invalid_grant" });
      c.used = true; // a request that was refused above does not spend the code
      return send(res, 200, issue());
    }
    if (req.method === "POST" && p === "/open/third-party/users/current/revoke") {
      const a = String(req.headers.authorization ?? "").replace(/^Bearer /, "");
      const e = access.get(a);
      if (e) {
        access.delete(a);
        refreshes.delete(e.refresh);
      }
      return send(res, 200, { status: 0 });
    }
    if (p.startsWith("/audio/")) return send(res, 200, clip, "audio/wav");
    if (!p.startsWith("/open/third-party/files")) return send(res, 404, { error: "not found" });
    if (expired) return send(res, 200, { status: -419, msg: "workspace token expired" });
    if (STRICT && !access.has(String(req.headers.authorization ?? "").replace(/^Bearer /, ""))) return send(res, 200, { status: -401, msg: "unauthorized" });
    const one = /^\/open\/third-party\/files\/([^/]+)$/.exec(p);
    if (one) {
      const f = files.find((x) => x.id === decodeURIComponent(one[1]));
      return f ? send(res, 200, { ...f, presigned_url: `${PUBLIC}/audio/${encodeURIComponent(f.id)}.wav` }) : send(res, 404, { error: "no such file" });
    }
    return send(res, 200, { data: files });
  })
  .listen(PORT, HOST, () => process.stderr.write(`plaud-fake: listening on ${HOST}:${PORT}, public ${PUBLIC}\n`));
