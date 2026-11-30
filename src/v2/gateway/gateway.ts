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
import { handleOpenAi, OPENAI_PREFIX, type OpenAiOptions } from "./openai";

export const BEDROCK_PREFIX = "/v1/llm/bedrock";
export const ANTHROPIC_PREFIX = "/v1/llm/anthropic";
/** The header that carries the gateway token. Claude Code sends it through `ANTHROPIC_CUSTOM_HEADERS`. */
export const TOKEN_HEADER = "x-tonoman-gateway-token";

/** The largest request body the gateway forwards. A turn's prompt with its whole context fits well. */
const MAX_BODY = 20 * 1024 * 1024;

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
  const signer = o.bedrock
    ? new SignatureV4({ service: "bedrock", region: o.bedrock.region, credentials: o.bedrock.credentials, sha256: Sha256 })
    : undefined;

  return async (req, res) => {
    const url = new URL(req.url ?? "/", "http://gateway");
    if (url.pathname.startsWith(OPENAI_PREFIX + "/")) {
      if (!o.openai) return false;
      const t = req.headers[TOKEN_HEADER];
      await handleOpenAi(req, res, o.openai, verifyToken(o.secret, Array.isArray(t) ? t[0] : t));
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

    let upstream: Response;
    if (isBedrock) {
      if (!o.bedrock || !signer) return answer(res, 404, "not_configured", "Bedrock is not configured."), true;
      const found = bedrockModelOf(url.pathname.slice(BEDROCK_PREFIX.length));
      if (!found) return answer(res, 404, "not_found", "Not a Bedrock runtime path."), true;
      const { model, path } = found;
      if (o.bedrock.allowModels?.length && !o.bedrock.allowModels.includes(model)) {
        return answer(res, 403, "model_not_allowed", `The model ${model} is not allowed here.`), true;
      }
      const endpoint = new URL(o.bedrock.endpoint ?? `https://bedrock-runtime.${o.bedrock.region}.amazonaws.com`);
      const headers: Record<string, string> = {
        host: endpoint.host,
        "content-type": String(req.headers["content-type"] ?? "application/json"),
        accept: String(req.headers["accept"] ?? "application/json"),
      };
      const signed = await signer.sign({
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
      if (!o.anthropic) return answer(res, 404, "not_configured", "The Anthropic API is not configured."), true;
      const endpoint = o.anthropic.endpoint ?? "https://api.anthropic.com";
      const headers: Record<string, string> = {
        "content-type": String(req.headers["content-type"] ?? "application/json"),
        "x-api-key": o.anthropic.apiKey,
      };
      for (const h of ["anthropic-version", "anthropic-beta", "accept"]) {
        const v = req.headers[h];
        if (v) headers[h] = String(v);
      }
      upstream = await doFetch(endpoint + url.pathname.slice(ANTHROPIC_PREFIX.length) + url.search, { method: "POST", headers, body });
    }

    const out: Record<string, string> = {};
    upstream.headers.forEach((v, k) => {
      if (!["content-length", "content-encoding", "transfer-encoding", "connection"].includes(k)) out[k] = v;
    });
    res.writeHead(upstream.status, out);
    if (upstream.body) {
      await new Promise<void>((resolve, reject) => {
        Readable.fromWeb(upstream.body as import("node:stream/web").ReadableStream).on("error", reject).pipe(res).on("finish", resolve).on("error", reject);
      });
    } else res.end();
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
