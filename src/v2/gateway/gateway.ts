// The inference gateway in runtime-api (contract: "Inference gateway").
//
// A harness never holds the model credential. Claude Code calls this gateway as if it were Bedrock
// (`ANTHROPIC_BEDROCK_BASE_URL` + `CLAUDE_CODE_SKIP_BEDROCK_AUTH=1`) or the Anthropic API
// (`ANTHROPIC_BASE_URL`). The gateway checks the turn's gateway token, then forwards the request:
//   - Bedrock: signed with SigV4 by the credentials of runtime-api's own process (in a cluster, the
//     pod's identity; on a laptop, the default AWS chain);
//   - Anthropic: with the API key that runtime-api holds.
// The answer streams back as it arrives.
//
// The gateway token is `<workId>.<hmac>`: stateless, so any runtime-api replica can check it, and it
// names the work item the call is for, so usage can be counted per work item.

import { createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { SignatureV4 } from "@smithy/signature-v4";
import { Sha256 } from "@aws-crypto/sha256-js";
import type { AwsCredentialIdentityProvider } from "@smithy/types";
import { handleOpenAi, MODEL_NAME, OPENAI_PREFIX, type CallRecord, type OpenAiOptions } from "./openai";
import { UsageTap, type TapMode } from "./usage";
import { refusalBody, type Refusal } from "./budget";
import { ceilingPrice, costOf, DEFAULT_PRICES, priceFor, type PriceTable } from "./prices";

export const BEDROCK_PREFIX = "/v1/llm/bedrock";
export const ANTHROPIC_PREFIX = "/v1/llm/anthropic";
/** The header that carries the gateway token. Claude Code sends it through `ANTHROPIC_CUSTOM_HEADERS`. */
export const TOKEN_HEADER = "x-tonoman-gateway-token";

/** The largest request body the gateway forwards. A turn's prompt with its whole context fits well. */
const MAX_BODY = 20 * 1024 * 1024;

/** Where ONE work item's calls go, when its agent has its own inference route (Cloud's "Thinks with", second-brain#613). Never a value that is logged.
 *  `bedrock`: the route's region, with the route's keys or (none) the runtime's own AWS role. `anthropic`: the agent's own API key. `endpoint`: an https URL of
 *  an Anthropic-compatible gateway, with an optional key. `refused`: the route cannot run (a key is not set), said in words. */
export type GatewayRoute =
  | { kind: "bedrock"; region: string; credentials?: { accessKeyId: string; secretAccessKey: string } }
  | { kind: "anthropic"; apiKey: string }
  | { kind: "endpoint"; url: string; key?: string }
  | { kind: "refused"; why: string };

export interface GatewayOptions {
  /** The secret that signs gateway tokens. Every runtime-api replica has the same one. */
  secret: string;
  bedrock?: {
    region: string;
    credentials: AwsCredentialIdentityProvider;
    /** Model ids (or inference profile ids) the gateway forwards. Empty = any. */
    allowModels?: string[];
    /** For tests: the Bedrock runtime endpoint. Default `https://bedrock-runtime.<region>.amazonaws.com`. */
    endpoint?: string;
  };
  anthropic?: {
    apiKey: string;
    /** For tests. Default `https://api.anthropic.com`. */
    endpoint?: string;
  };
  /** Stores one call of a model (Bedrock, Anthropic) or of a model server. A failure is ignored: counting never fails a call. */
  record?: (c: CallRecord) => Promise<void>;
  /** Model id -> dollars for a million tokens. Default: the built-in table (prices.ts). */
  prices?: PriceTable;
  /** Says a thing worth reading once (a model that has no price). */
  log?: (line: string) => void;
  /** Says whether a call is over a budget (budget.ts). Asked before the call goes upstream. Without it, there are no budgets. */
  guard?: (who: { agent?: string; user?: string }) => Promise<Refusal | null>;
  /** The HTTP status of a call that is over a budget. Default 402: Claude Code does not retry it and shows the message (see the contract). */
  budgetStatus?: number;
  /** The agent and the person a work item is for. Asked when a call is recorded. */
  whoOf?: (workId: string) => Promise<{ agent?: string; user?: string }>;
  /** The route of a work item's agent, when it has one of its own. Without it, or with nothing back, the pool's own Bedrock and Anthropic settings are used. */
  routeOf?: (workId: string) => Promise<GatewayRoute | undefined>;
  /** OpenAI-compatible model servers (whisper, Ollama), served at `/v1/llm/openai/<name>/...` (see openai.ts). */
  openai?: OpenAiOptions;
  fetchImpl?: typeof fetch;
}

/** PURE: the token a work item's harness sends to the gateway. */
export function issueToken(secret: string, workId: string): string {
  return `${workId}.${sign(secret, workId)}`;
}

/** PURE: the work id a token is for, or null when the token is not valid. */
export function verifyToken(secret: string, token: string | undefined): string | null {
  if (!token) return null;
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return null;
  const workId = token.slice(0, dot);
  const given = Buffer.from(token.slice(dot + 1));
  const want = Buffer.from(sign(secret, workId));
  return given.length === want.length && timingSafeEqual(given, want) ? workId : null;
}

function sign(secret: string, workId: string): string {
  return createHmac("sha256", secret).update(workId).digest("base64url");
}

/** PURE: the model id in a Bedrock runtime path (`/model/<id>/invoke…`), decoded. */
export function bedrockModelOf(path: string): { model: string; path: string } | null {
  const m = /^\/model\/([^/]+)\/(invoke|invoke-with-response-stream|converse|converse-stream)$/.exec(path);
  if (!m) return null;
  const model = decodeURIComponent(m[1]);
  // Claude Code sends the model id as it is (`…-v1:0`); the AWS SDK sends it encoded (`…-v1%3A0`)
  // and signs that. Forward and sign the SDK's form, so the signature is the one Bedrock expects.
  return { model, path: `/model/${encodeURIComponent(model)}/${m[2]}` };
}

/** The gateway as a request handler. Answers true when the request was the gateway's to answer. */
export function createGateway(o: GatewayOptions): (req: IncomingMessage, res: ServerResponse) => Promise<boolean> {
  const doFetch = o.fetchImpl ?? fetch;
  const prices = o.prices ?? DEFAULT_PRICES;
  const unpriced = new Set<string>();
  const ceiling = ceilingPrice(prices);
  const signer = o.bedrock
    ? new SignatureV4({ service: "bedrock", region: o.bedrock.region, credentials: o.bedrock.credentials, sha256: Sha256 })
    : undefined;

  return async (req, res) => {
    const url = new URL(req.url ?? "/", "http://gateway");
    if (url.pathname.startsWith(OPENAI_PREFIX + "/")) {
      if (!o.openai) return false;
      const t = req.headers[TOKEN_HEADER];
      await handleOpenAi(req, res, { ...o.openai, record: o.openai.record ?? o.record, whoOf: o.openai.whoOf ?? o.whoOf }, verifyToken(o.secret, Array.isArray(t) ? t[0] : t));
      return true;
    }
    const isBedrock = url.pathname.startsWith(BEDROCK_PREFIX + "/");
    const isAnthropic = url.pathname.startsWith(ANTHROPIC_PREFIX + "/");
    if (!isBedrock && !isAnthropic) return false;

    const header = req.headers[TOKEN_HEADER];
    const workId = verifyToken(o.secret, Array.isArray(header) ? header[0] : header);
    if (!workId) return answer(res, 401, "bad_gateway_token", "The gateway token is missing or not valid."), true;
    if (req.method !== "POST") return answer(res, 405, "method_not_allowed", "Only POST is forwarded."), true;

    let body: Buffer;
    try {
      body = await readBody(req, MAX_BODY);
    } catch {
      return answer(res, 413, "too_large", "The request body is too large."), true;
    }

    const started = Date.now();
    // The agent and the person come from the work item that the gateway token names, never from the request. Asked once.
    const whoP: Promise<{ agent?: string; user?: string }> = o.whoOf ? o.whoOf(workId).catch(() => ({})) : Promise.resolve({});
    const rec: CallRecord = { at: new Date(started).toISOString(), workId, upstream: isBedrock ? "bedrock" : "anthropic", path: "other", status: 0, bytesIn: body.length, bytesOut: 0, ms: 0 };
    let stored = false;
    const finish = (status: number, tap?: UsageTap): void => {
      if (stored) return;
      stored = true;
      rec.status = status;
      rec.ms = Date.now() - started;
      const u = tap?.result();
      if (u) {
        Object.assign(rec, { inputTokens: u.inputTokens, outputTokens: u.outputTokens, cacheReadTokens: u.cacheReadTokens, cacheWriteTokens: u.cacheWriteTokens });
        const price = priceFor(prices, rec.model);
        if (price) rec.costUsd = costOf(u, price);
        else {
          // A model with no price is counted at the highest price of the table and flagged: never at 0, which would let a new model id pass a dollar budget. It never blocks a call.
          rec.costUsd = costOf(u, ceiling);
          rec.priceUnknown = true;
          const name = rec.model ?? "(no model name)";
          if (!unpriced.has(name)) {
            unpriced.add(name);
            o.log?.(`gateway: no price for ${name}: its calls are counted at the highest price of the table (${ceiling.input} in, ${ceiling.output} out dollars for a million tokens) and marked price_unknown; add it to the table (TONOMAN_PRICES)`);
          }
        }
      }
      void (async () => {
        try {
          const who = await whoP;
          if (who.agent) rec.agentId = who.agent;
          if (who.user) rec.userId = who.user;
          await o.record?.(rec);
        } catch {
          /* counting never fails a call */
        }
      })();
    };
    // A call that is over a budget is refused here, before anything is sent upstream.
    if (o.guard) {
      const who = await whoP;
      const refusal = await o.guard(who);
      if (refusal) {
        const status = o.budgetStatus ?? 402;
        finish(status);
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(refusalBody(refusal)));
        return true;
      }
    }
    // The agent's own route (Cloud's inference route), if it has one: it decides the upstream and the credential of this work item's calls.
    const route = o.routeOf ? await o.routeOf(workId).catch(() => undefined) : undefined;
    if (route?.kind === "refused") return answer(res, 424, "route_not_ready", route.why), true;
    if (route && (isBedrock ? route.kind !== "bedrock" : route.kind === "bedrock")) return answer(res, 403, "route_mismatch", "This agent's route does not go this way."), true;
    let tapMode: TapMode = "json";
    let upstream: Response;
    if (isBedrock) {
      const own = route?.kind === "bedrock" ? route : undefined;
      const bedrockSigner = own
        ? o.bedrock || own.credentials
          ? new SignatureV4({ service: "bedrock", region: own.region, credentials: own.credentials ? async () => own.credentials! : o.bedrock!.credentials, sha256: Sha256 })
          : undefined
        : signer;
      if ((!o.bedrock && !own) || !bedrockSigner) return answer(res, 404, "not_configured", "Bedrock is not configured."), true;
      const found = bedrockModelOf(url.pathname.slice(BEDROCK_PREFIX.length));
      if (!found) return answer(res, 404, "not_found", "Not a Bedrock runtime path."), true;
      const { model, path } = found;
      if (MODEL_NAME.test(model)) rec.model = model;
      rec.path = "/" + path.split("/").pop();
      tapMode = path.endsWith("-stream") ? "eventstream" : "json";
      // The operator's allow-list is for the pool's own credential. An agent that brings its own keys chose its own model.
      if (!(own?.credentials) && o.bedrock?.allowModels?.length && !o.bedrock.allowModels.includes(model)) {
        return answer(res, 403, "model_not_allowed", `The model ${model} is not allowed here.`), true;
      }
      const endpoint = new URL(o.bedrock?.endpoint ?? `https://bedrock-runtime.${own?.region ?? o.bedrock!.region}.amazonaws.com`);
      const headers: Record<string, string> = {
        host: endpoint.host,
        "content-type": String(req.headers["content-type"] ?? "application/json"),
        accept: String(req.headers["accept"] ?? "application/json"),
      };
      const signed = await bedrockSigner.sign({
        method: "POST",
        protocol: endpoint.protocol,
        hostname: endpoint.hostname,
        port: endpoint.port ? Number(endpoint.port) : undefined,
        path,
        headers,
        body,
      });
      upstream = await doFetch(new URL(path, endpoint), { method: "POST", headers: signed.headers as Record<string, string>, body });
    } else {
      if (!o.anthropic && !route) return answer(res, 404, "not_configured", "The Anthropic API is not configured."), true;
      // The agent's own key or endpoint, or else the pool's. A key never goes into a log, a record or an event.
      const endpoint = route?.kind === "endpoint" ? route.url.replace(/\/+$/, "").replace(/\/v1$/, "") : (o.anthropic?.endpoint ?? "https://api.anthropic.com");
      const headers: Record<string, string> = {
        "content-type": String(req.headers["content-type"] ?? "application/json"),
        ...(route?.kind === "endpoint" ? (route.key ? { "x-api-key": route.key, authorization: `Bearer ${route.key}` } : {}) : { "x-api-key": route?.kind === "anthropic" ? route.apiKey : o.anthropic!.apiKey }),
      };
      for (const h of ["anthropic-version", "anthropic-beta", "accept"]) {
        const v = req.headers[h];
        if (v) headers[h] = String(v);
      }
      const apiPath = url.pathname.slice(ANTHROPIC_PREFIX.length);
      if (/^\/v1\/[a-z_/]{1,40}$/.test(apiPath)) rec.path = apiPath;
      try {
        const m = (JSON.parse(body.toString("utf8")) as { model?: unknown }).model;
        if (typeof m === "string" && MODEL_NAME.test(m)) rec.model = m;
      } catch {
        /* not JSON: no model name */
      }
      upstream = await doFetch(endpoint + apiPath + url.search, { method: "POST", headers, body });
    }
    if (!isBedrock && /text\/event-stream/i.test(upstream.headers.get("content-type") ?? "")) tapMode = "sse";

    const out: Record<string, string> = {};
    upstream.headers.forEach((v, k) => {
      if (!["content-length", "content-encoding", "transfer-encoding", "connection"].includes(k)) out[k] = v;
    });
    res.writeHead(upstream.status, out);
    if (upstream.body) {
      // The tap reads a copy of each chunk. The chunk is already on its way to the caller: the tap cannot delay or change it.
      const tap = new UsageTap(tapMode);
      res.on("close", () => finish(res.writableEnded ? upstream.status : 499, tap));
      try {
        await new Promise<void>((resolve, reject) => {
          Readable.fromWeb(upstream.body as import("node:stream/web").ReadableStream)
            .on("data", (c: Buffer) => {
              rec.bytesOut += c.length;
              tap.push(c);
            })
            .on("error", reject)
            .pipe(res)
            .on("finish", resolve)
            .on("error", reject);
        });
      } catch (e) {
        finish(499, tap);
        throw e;
      }
    } else {
      res.end();
      finish(upstream.status);
    }
    return true;
  };
}

function answer(res: ServerResponse, status: number, code: string, message: string): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: { code, message } }));
}

async function readBody(req: IncomingMessage, max: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > max) throw new Error("too large");
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}
