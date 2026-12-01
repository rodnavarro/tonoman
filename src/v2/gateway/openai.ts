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
import { Transform, type TransformCallback } from "node:stream";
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
  /** The agent and the person of the work item, for a model call (Bedrock, Anthropic). */
  agentId?: string;
  userId?: string;
  /** The tokens of a model call, read from its answer as it went by. Absent when the answer had none. */
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /** The cost in US dollars, worked out with the price table when the call was recorded. */
  costUsd?: number;
  /** True when the model has no price in the table: the cost is then 0 and the call is not counted in money. */
  priceUnknown?: boolean;
}
export interface OpenAiOptions {
  upstreams: Record<string, OpenAiUpstream>;
  keys?: Record<string, OpenAiKey>;
  /** The largest request body that is forwarded, in bytes. Default 200 MB (a long recording). */
  maxBody?: number;
  /** The largest JSON request body, in bytes. Default 10 MB. A JSON body is read whole; only a stream (a recording) may be larger. */
  maxJson?: number;
  /** The upstream names a work item's token may call. Default: all of them. A named key has its own scope (`allow`). */
  tokenUpstreams?: string[];
  /** How long to wait for the upstream to start its answer, in ms. Default 10 minutes. */
  timeoutMs?: number;
  /** Stores one call. A failure is ignored: counting never fails a call. */
  record?: (c: CallRecord) => Promise<void>;
  /** Names the agent of a work item, for the record of its call. A failure leaves the record without an agent. */
  whoOf?: (workId: string) => Promise<{ agent?: string; user?: string }>;
}

const DEFAULT_MAX_BODY = 200 * 1024 * 1024;
const DEFAULT_MAX_JSON = 10 * 1024 * 1024;
/** What a record may hold of what a caller wrote: a model name that looks like one, and the numbers that are counted. */
export const MODEL_NAME = /^[A-Za-z0-9._:/-]{1,100}$/;
const COUNTED = ["prompt_tokens", "completion_tokens", "total_tokens", "input_tokens", "output_tokens", "duration"];
/** An answer to a failed call is relayed after the upstream key is taken out of it (up to this size). */
const MAX_ERROR_BODY = 1024 * 1024;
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

/** Only the counted numbers of the upstream's `usage` (or its `duration`). Nothing else it said is kept. */
function countedUsage(a: { usage?: unknown; duration?: unknown }): Record<string, number> | undefined {
  const src = a.usage && typeof a.usage === "object" ? (a.usage as Record<string, unknown>) : typeof a.duration === "number" ? { duration: a.duration } : undefined;
  if (!src) return undefined;
  const out: Record<string, number> = {};
  for (const k of COUNTED) {
    const v = src[k];
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

/** The forms in which an upstream key can come back in an answer: itself, and its base64 at the three alignments. */
function keyForms(key: string): string[] {
  const forms = new Set<string>([key, encodeURIComponent(key), Buffer.from(key).toString("base64"), Buffer.from(`Bearer ${key}`).toString("base64")]);
  for (const pad of ["", "x", "xx"]) {
    const b = Buffer.from(pad + key).toString("base64").replace(/=+$/, "");
    const inner = b.slice(pad ? 4 : 0, Math.max(4, b.length - 4)); // the part that does not depend on the neighbours
    if (inner.length >= 8) forms.add(inner);
  }
  return [...forms].filter((f) => f.length >= 8);
}
const scrubText = (text: string, forms: string[]): string => forms.reduce((t, f) => t.split(f).join("[removed]"), text);

/** A JSON answer with the key taken out of every string, after the escapes are read (`\u0075p-...` is the key too). Text that does not parse is scrubbed as text. */
function scrubJson(raw: string, forms: string[]): string {
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return scrubText(v, forms);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [scrubText(k, forms), walk(x)]));
    return v;
  };
  try {
    return scrubText(JSON.stringify(walk(JSON.parse(raw))), forms);
  } catch {
    return scrubText(raw, forms);
  }
}

/**
 * A stream that takes the key out of what passes (an answer that is not JSON, or a stream of events). A key can be cut between two chunks, so the end of
 * what was seen is kept back until the next chunk (or the end) shows whether it goes on as the key: only the longest end that is the start of a form of the
 * key, so ordinary text is not delayed. Bytes are kept whole by reading them as latin1 (the key is ASCII). Nothing else is changed.
 */
function scrubStream(forms: string[]): Transform {
  const keep = Math.max(...forms.map((f) => f.length)) - 1;
  const heldLength = (t: string): number => {
    for (let n = Math.min(keep, t.length); n > 0; n--) {
      const end = t.slice(t.length - n);
      if (forms.some((f) => f.startsWith(end))) return n;
    }
    return 0;
  };
  let held = "";
  return new Transform({
    transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback) {
      const text = scrubText(held + chunk.toString("latin1"), forms);
      const n = heldLength(text);
      held = text.slice(text.length - n);
      cb(null, Buffer.from(text.slice(0, text.length - n), "latin1"));
    },
    flush(cb: TransformCallback) {
      cb(null, Buffer.from(scrubText(held, forms), "latin1"));
    },
  });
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

  // The path is checked as the client sent it: `new URL` would first resolve dot segments and turn a backslash into a slash.
  const route = routeOf((req.url ?? "").split("?")[0]);
  if (!route) return answer(res, 404, "not_found", "Not a path this route forwards.");
  const up = o.upstreams[route.name];
  if (!up) return answer(res, 404, "unknown_upstream", `There is no upstream "${route.name}".`);
  if (keyName && !o.keys![keyName].allow.includes(route.name)) return answer(res, 403, "not_allowed", "This key may not call this upstream.");
  if (tokenWorkId && o.tokenUpstreams && !o.tokenUpstreams.includes(route.name)) return answer(res, 403, "not_allowed", "A work item may not call this upstream.");
  const want = route.path === "/models" ? "GET" : "POST";
  if (req.method !== want) return answer(res, 405, "method_not_allowed", `Only ${want} is forwarded for this path.`);

  const isJson = /^application\/json/i.test(String(req.headers["content-type"] ?? ""));
  const maxBody = o.maxBody ?? DEFAULT_MAX_BODY;
  const maxJson = Math.min(maxBody, o.maxJson ?? DEFAULT_MAX_JSON);
  const declared = Number(req.headers["content-length"] ?? 0);
  if (declared > (isJson ? maxJson : maxBody)) return answer(res, 413, "too_large", "The request body is too large.");

  const rec: CallRecord = { at: new Date(started).toISOString(), upstream: route.name, path: route.path, status: 0, bytesIn: 0, bytesOut: 0, ms: 0 };
  if (tokenWorkId) rec.workId = tokenWorkId;
  if (keyName) rec.keyName = keyName;
  let stored = false;
  const finish = (status: number): void => {
    if (stored) return;
    stored = true;
    rec.status = status;
    rec.ms = Date.now() - started;
    void (async () => {
      if (tokenWorkId && o.whoOf) {
        const who = await o.whoOf(tokenWorkId).catch(() => ({}) as { agent?: string; user?: string });
        if (who.agent) rec.agentId = who.agent;
        if (who.user) rec.userId = who.user;
      }
      await o.record?.(rec);
    })().catch(() => {});
  };

  // The body: a JSON body is read (it is small) so the model name can be mapped; anything else streams through.
  let json: Buffer | undefined;
  if (isJson && req.method === "POST") {
    const b = await readAll(req, maxJson);
    if (!b) return finish(413), answer(res, 413, "too_large", "The request body is too large.");
    let obj: Record<string, unknown> | undefined;
    try {
      obj = JSON.parse(b.toString("utf8")) as Record<string, unknown>;
    } catch {
      obj = undefined;
    }
    if (obj && typeof obj.model === "string") {
      if (MODEL_NAME.test(obj.model)) rec.model = obj.model; // a caller's text is not stored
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
    if (!res.writableEnded) {
      finish(499); // the caller went away
      upReq.destroy();
    }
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
    const forms = up.key ? keyForms(up.key) : [];
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(ur.headers)) {
      if (v === undefined || ["content-length", "content-encoding", "transfer-encoding", "connection", "set-cookie", "location", "content-location"].includes(k)) continue;
      const value = Array.isArray(v) ? v.join(", ") : v;
      if (forms.some((f) => value.includes(f))) continue; // a header that holds the upstream key is not passed on
      out[k] = value;
    }
    const status = ur.statusCode ?? 502;
    const isJsonAnswer = /^application\/json/i.test(String(ur.headers["content-type"] ?? ""));
    // An upstream that refuses a credential may print the credential it got. A refusal, and any failure that is not JSON, gets a fixed text.
    const fixed = (code: string, message: string) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code, message } }));
    };
    if (isJsonAnswer || status >= 400) {
      const body = await readAll(ur, isJsonAnswer ? MAX_JSON_ANSWER : MAX_ERROR_BODY);
      if (!body) return finish(502), answer(res, 502, "answer_too_large", "The upstream answer is too large.");
      rec.bytesOut = body.length;
      if (isJsonAnswer) {
        try {
          const u = countedUsage(JSON.parse(body.toString("utf8")) as { usage?: unknown; duration?: unknown });
          if (u) rec.usage = u;
        } catch {
          /* not JSON after all: nothing to count */
        }
      }
      finish(status);
      if (status === 401 || status === 403) return void fixed("upstream_rejected", "The upstream refused the credential of the gateway.");
      if (!isJsonAnswer) return void fixed("upstream_error", `The upstream answered with the status ${status}.`);
      res.writeHead(status, out);
      return void res.end(forms.length ? scrubJson(body.toString("utf8"), forms) : body);
    }
    res.writeHead(status, out);
    ur.on("data", (c: Buffer) => (rec.bytesOut += c.length));
    ur.on("error", () => res.destroy());
    ur.on("end", () => finish(status));
    // What is not JSON (text, a stream of events) passes through a scrub that holds back a few characters, so a key cut between two chunks is found.
    if (forms.length) ur.pipe(scrubStream(forms)).pipe(res);
    else ur.pipe(res);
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
