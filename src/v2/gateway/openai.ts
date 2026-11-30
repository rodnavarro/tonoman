// The gateway route to OpenAI-compatible model servers (whisper, Ollama): `POST /v1/llm/openai/<name>/<path>`.
//
// `<name>` is an upstream of the runtime's config (TONOMAN_OPENAI_UPSTREAMS). The URL of an upstream is never taken from a
// request, and only the paths of ALLOWED_PATHS are forwarded, checked after decoding and normalising. A caller is a work item
// (its gateway token) or a named key with a scope (TONOMAN_OPENAI_KEYS). The upstream's own key is added here and never
// goes back to the caller. An upstream may name an HTTP proxy (a tailnet egress): only its requests go through it.
//
// What is counted per call is its shape (who, which upstream, status, bytes, time, the usage the upstream reports). No request
// body, no answer body, no prompt and no key is ever stored or logged.
import { createHash, timingSafeEqual } from "node:crypto";
import * as http from "node:http";
import * as https from "node:https";
import * as net from "node:net";
import * as tls from "node:tls";
import { Transform } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";

export const OPENAI_PREFIX = "/v1/llm/openai";
/** Only these paths are forwarded. `/models` is a GET; the others are POSTs. */
export const ALLOWED_PATHS = ["/audio/transcriptions", "/chat/completions", "/embeddings", "/models"] as const;

export interface OpenAiUpstream {
  /** The base URL of the server, e.g. `http://host:11434/v1`. http or https. */
  url: string;
  /** Sent to the upstream as `Authorization: Bearer`. Never sent to the caller. */
  key?: string;
  /** Friendly model name -> the server's name. Applied to a JSON request body only. */
  models?: Record<string, string>;
  /** An HTTP proxy for the requests to this upstream only (for example a tailnet egress). */
  proxy?: string;
}
export interface OpenAiKey {
  key: string;
  /** The upstream names this key may call. */
  allow: string[];
}
/** One call, as counted. It holds no body, no prompt and no key. */
export interface CallRecord {
  at: string;
  workId?: string;
  keyName?: string;
  upstream: string;
  model?: string;
  path: string;
  status: number;
  bytesIn: number;
  bytesOut: number;
  ms: number;
  usage?: Record<string, unknown>;
}
export interface OpenAiOptions {
  upstreams: Record<string, OpenAiUpstream>;
  keys?: Record<string, OpenAiKey>;
  /** The largest request body that is forwarded, in bytes. Default 200 MB (a long recording). */
  maxBody?: number;
  /** How long to wait for the upstream to start its answer, in ms. Default 10 minutes. */
  timeoutMs?: number;
  /** Stores one call. A failure is ignored: counting never fails a call. */
  record?: (c: CallRecord) => Promise<void>;
}

const DEFAULT_MAX_BODY = 200 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 10 * 60_000;
/** A JSON answer is read whole to find its `usage`. A larger one is passed on as a stream. */
const MAX_JSON_ANSWER = 10 * 1024 * 1024;

const isHttpUrl = (s: string): boolean => {
  try {
    const u = new URL(s);
    return (u.protocol === "http:" || u.protocol === "https:") && !!u.hostname;
  } catch {
    return false;
  }
};

/** Reads TONOMAN_OPENAI_UPSTREAMS. Throws on a URL that is not http(s), so a bad config stops the start. */
export function parseUpstreams(json: string): Record<string, OpenAiUpstream> {
  const raw = JSON.parse(json) as Record<string, OpenAiUpstream>;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("TONOMAN_OPENAI_UPSTREAMS must be a JSON object");
  for (const [name, u] of Object.entries(raw)) {
    if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new Error(`upstream name "${name}" is not valid`);
    if (!u || typeof u.url !== "string" || !isHttpUrl(u.url)) throw new Error(`upstream "${name}": url must be an http or https URL`);
    if (u.proxy !== undefined && (!isHttpUrl(u.proxy) || new URL(u.proxy).protocol !== "http:")) throw new Error(`upstream "${name}": proxy must be an http URL`);
  }
  return raw;
}

/** Reads TONOMAN_OPENAI_KEYS: `{ "<name>": { "key": "...", "allow": ["<upstream>"] } }`. */
export function parseKeys(json: string): Record<string, OpenAiKey> {
  const raw = JSON.parse(json) as Record<string, OpenAiKey>;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("TONOMAN_OPENAI_KEYS must be a JSON object");
  for (const [name, k] of Object.entries(raw)) {
    if (!k || typeof k.key !== "string" || !k.key) throw new Error(`key "${name}": key is empty`);
    if (!Array.isArray(k.allow) || !k.allow.length || k.allow.some((a) => typeof a !== "string" || !a)) throw new Error(`key "${name}": allow must list upstream names`);
  }
  return raw;
}

/**
 * PURE: the upstream name and the path of a request path, or null when it is not a path this route forwards. The path is
 * decoded once, then it must be exactly one of ALLOWED_PATHS: no `.` or `..` segment, no empty segment, no `\`, no NUL, no
 * second encoding, no trailing slash.
 */
export function routeOf(pathname: string): { name: string; path: (typeof ALLOWED_PATHS)[number] } | null {
  if (!pathname.startsWith(OPENAI_PREFIX + "/")) return null;
  // An encoded slash, backslash or NUL is refused as it is, before it can become a separator.
  if (/%(2f|5c|00)/i.test(pathname)) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname.slice(OPENAI_PREFIX.length));
  } catch {
    return null;
  }
  if (/[\\\0%]/.test(decoded) || decoded.includes("//")) return null;
  const parts = decoded.split("/"); // ["", name, ...path]
  if (parts.length < 3 || parts[0] !== "") return null;
  if (parts.some((p, i) => i > 0 && (p === "" || p === "." || p === ".."))) return null;
  const name = parts[1];
  if (!/^[A-Za-z0-9._-]+$/.test(name)) return null;
  const path = "/" + parts.slice(2).join("/");
  return (ALLOWED_PATHS as readonly string[]).includes(path) ? { name, path: path as (typeof ALLOWED_PATHS)[number] } : null;
}

const sha = (s: string) => createHash("sha256").update(s).digest();

/** The name of the key that `Authorization: Bearer <value>` carries. Every key is compared, in constant time. */
function keyNameOf(keys: Record<string, OpenAiKey> | undefined, header: string | undefined): string | null {
  const m = /^Bearer (.+)$/.exec(header ?? "");
  if (!m || !keys) return null;
  const given = sha(m[1]);
  let found: string | null = null;
  for (const [name, k] of Object.entries(keys)) if (timingSafeEqual(given, sha(k.key))) found = name;
  return found;
}

function answer(res: ServerResponse, status: number, code: string, message: string): void {
  if (res.headersSent) return void res.destroy();
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: { code, message } }));
}

/** A socket to `target`, through the HTTP proxy with CONNECT (tls for an https target). */
function tunnel(proxy: URL, target: URL, timeoutMs: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const host = `${target.hostname}:${target.port || (target.protocol === "https:" ? 443 : 80)}`;
    const r = http.request({ host: proxy.hostname, port: proxy.port || 80, method: "CONNECT", path: host, headers: { host }, timeout: timeoutMs });
    r.on("connect", (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        return reject(new Error(`proxy answered ${res.statusCode}`));
      }
      resolve(target.protocol === "https:" ? tls.connect({ socket, servername: target.hostname }) : socket);
    });
    r.on("timeout", () => r.destroy(new Error("proxy timed out")));
    r.on("error", reject);
    r.end();
  });
}

/** An agent that opens each connection through the proxy. */
function proxyAgent(proxy: URL, target: URL, timeoutMs: number): http.Agent {
  const agent = target.protocol === "https:" ? new https.Agent({ keepAlive: false }) : new http.Agent({ keepAlive: false });
  (agent as unknown as { createConnection: (o: unknown, cb: (e: Error | null, s?: net.Socket) => void) => void }).createConnection = (_o, cb) => {
    tunnel(proxy, target, timeoutMs).then((s) => cb(null, s), (e) => cb(e as Error));
  };
  return agent;
}

async function readAll(req: IncomingMessage, max: number): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > max) return null;
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}

/** The gateway calls this for each request under OPENAI_PREFIX. `tokenWorkId` is the work id of a valid gateway token, or null. */
export async function handleOpenAi(req: IncomingMessage, res: ServerResponse, o: OpenAiOptions, tokenWorkId: string | null): Promise<void> {
  const started = Date.now();
  const url = new URL(req.url ?? "/", "http://gateway");
  const authz = Array.isArray(req.headers.authorization) ? req.headers.authorization[0] : req.headers.authorization;
  const keyName = tokenWorkId ? null : keyNameOf(o.keys, authz);
  if (!tokenWorkId && !keyName) return answer(res, 401, "bad_gateway_credential", "A gateway token or a gateway key is needed.");

  const route = routeOf(url.pathname);
  if (!route) return answer(res, 404, "not_found", "Not a path this route forwards.");
  const up = o.upstreams[route.name];
  if (!up) return answer(res, 404, "unknown_upstream", `There is no upstream "${route.name}".`);
  if (keyName && !o.keys![keyName].allow.includes(route.name)) return answer(res, 403, "not_allowed", "This key may not call this upstream.");
  const want = route.path === "/models" ? "GET" : "POST";
  if (req.method !== want) return answer(res, 405, "method_not_allowed", `Only ${want} is forwarded for this path.`);

  const maxBody = o.maxBody ?? DEFAULT_MAX_BODY;
  const declared = Number(req.headers["content-length"] ?? 0);
  if (declared > maxBody) return answer(res, 413, "too_large", "The request body is too large.");

  const rec: CallRecord = { at: new Date(started).toISOString(), upstream: route.name, path: route.path, status: 0, bytesIn: 0, bytesOut: 0, ms: 0 };
  if (tokenWorkId) rec.workId = tokenWorkId;
  if (keyName) rec.keyName = keyName;
  let stored = false;
  const finish = (status: number): void => {
    if (stored) return;
    stored = true;
    rec.status = status;
    rec.ms = Date.now() - started;
    void Promise.resolve(o.record?.(rec)).catch(() => {});
  };

  // The body: a JSON body is read (it is small) so the model name can be mapped; anything else streams through.
  const isJson = /^application\/json/i.test(String(req.headers["content-type"] ?? ""));
  let json: Buffer | undefined;
  if (isJson && req.method === "POST") {
    const b = await readAll(req, maxBody);
    if (!b) return finish(413), answer(res, 413, "too_large", "The request body is too large.");
    let obj: Record<string, unknown> | undefined;
    try {
      obj = JSON.parse(b.toString("utf8")) as Record<string, unknown>;
    } catch {
      obj = undefined;
    }
    if (obj && typeof obj.model === "string") {
      rec.model = obj.model;
      const mapped = up.models?.[obj.model];
      json = mapped ? Buffer.from(JSON.stringify({ ...obj, model: mapped })) : b;
    } else json = b;
    rec.bytesIn = json.length;
  }

  const target = new URL(up.url.replace(/\/+$/, "") + route.path);
  const lib = target.protocol === "https:" ? https : http;
  const timeoutMs = o.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const headers: Record<string, string> = {};
  for (const h of ["content-type", "accept"]) {
    const v = req.headers[h];
    if (v) headers[h] = String(v);
  }
  if (up.key) headers.authorization = `Bearer ${up.key}`;
  if (json) headers["content-length"] = String(json.length);
  else if (req.headers["content-length"]) headers["content-length"] = String(req.headers["content-length"]);

  const upReq = lib.request(target, { method: want, headers, agent: up.proxy ? proxyAgent(new URL(up.proxy), target, timeoutMs) : undefined });
  const timer = setTimeout(() => upReq.destroy(Object.assign(new Error("timeout"), { code: "GATEWAY_TIMEOUT" })), timeoutMs);
  timer.unref();
  res.on("close", () => {
    if (!res.writableEnded) upReq.destroy();
    clearTimeout(timer);
  });

  upReq.on("error", (e: Error & { code?: string }) => {
    clearTimeout(timer);
    if (e.code === "GATEWAY_TIMEOUT") (finish(504), answer(res, 504, "upstream_timeout", "The upstream did not answer in time."));
    else if (e.code === "GATEWAY_TOO_LARGE") (finish(413), answer(res, 413, "too_large", "The request body is too large."));
    else (finish(502), answer(res, 502, "upstream_unreachable", "The upstream could not be reached."));
  });

  upReq.on("response", async (ur) => {
    clearTimeout(timer);
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(ur.headers)) {
      if (v !== undefined && !["content-length", "content-encoding", "transfer-encoding", "connection", "set-cookie"].includes(k)) out[k] = Array.isArray(v) ? v.join(", ") : v;
    }
    const status = ur.statusCode ?? 502;
    if (/^application\/json/i.test(String(ur.headers["content-type"] ?? ""))) {
      const body = await readAll(ur, MAX_JSON_ANSWER);
      if (body) {
        try {
          const a = JSON.parse(body.toString("utf8")) as { usage?: unknown; duration?: unknown };
          if (a.usage && typeof a.usage === "object") rec.usage = a.usage as Record<string, unknown>;
          else if (typeof a.duration === "number") rec.usage = { duration: a.duration };
        } catch {
          /* not JSON after all: nothing to count */
        }
        rec.bytesOut = body.length;
        finish(status);
        res.writeHead(status, out);
        return void res.end(body);
      }
      return answer(res, 502, "answer_too_large", "The upstream answer is too large.");
    }
    res.writeHead(status, out);
    ur.on("data", (c: Buffer) => (rec.bytesOut += c.length));
    ur.on("error", () => res.destroy());
    ur.on("end", () => finish(status));
    ur.pipe(res);
  });

  if (json) return void upReq.end(json);
  if (want === "GET") return void upReq.end();
  // A body that streams through: counted, and cut off when it passes the limit.
  const count = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      rec.bytesIn += chunk.length;
      if (rec.bytesIn > maxBody) return cb(Object.assign(new Error("too large"), { code: "GATEWAY_TOO_LARGE" }));
      cb(null, chunk);
    },
  });
  count.on("error", (e) => upReq.destroy(e));
  req.on("error", () => upReq.destroy());
  req.pipe(count).pipe(upReq);
}
