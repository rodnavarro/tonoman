// The loopback server for the tools of a turn (docs/v2/contract.md, "Tools of a turn").
//
// `tonoman plaud | calendar | meeting-recap` are the worker's own tools (src/worker/localtools.ts). In v1 the brain broker carried them to the worker. A v2 worker has no broker: the
// `tonoman` command of a turn calls this server, with the turn token as the bearer.
//
// The worker has no key to check a turn token's signature, and does not try. A token works here only while a run that holds it has been granted (`grant`, released when the run
// ends), and only for the tool groups that agent's skills bring. Who the call is for (the agent, the person) is read from the token's claims: the same values runtime-api made
// from the work item. The server listens on 127.0.0.1 only. It holds no credential: a tool reaches Tonoman Cloud with the turn token the call carried (`currentTurnToken`).
import { AsyncLocalStorage } from "node:async_hooks";
import * as http from "node:http";
import { scrubbedText } from "../../safereason";
import { classOf, FAILURE_SENTENCE } from "../../toolfailure";
import type { AddressInfo } from "node:net";

const MAX_BODY = 1_000_000;
const turn = new AsyncLocalStorage<{ token: string; api: string | undefined; files: string[] }>();
/** The files the person sent in the turn that is running: set around the turn by the runtime, read when a run takes its grant. */
export const turnMedia = new AsyncLocalStorage<string[]>();

/** The turn token of the tool call that is running (a tool uses it for the calls it makes to Tonoman Cloud), or undefined. */
export function currentTurnToken(): string | undefined {
  return turn.getStore()?.token;
}

/** The address of Tonoman Cloud's API that the turn of the running tool call was given (`TONOMAN_API_URL`), or undefined. */
export function currentTurnApi(): string | undefined {
  return turn.getStore()?.api;
}

/** The files the person sent in the turn of the running tool call (paths on the worker's own disk, made by the worker from the work item). */
export function currentTurnFiles(): string[] {
  return turn.getStore()?.files ?? [];
}

/** PURE: the agent, the person and the expiry (whole seconds) in a turn token, or undefined for anything that is not one. The signature is not checked here (see above). */
export function claimsOf(token: string): { agent: string; user: string; exp: number } | undefined {
  const m = /^tt1\.([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]+$/.exec(token);
  if (!m) return undefined;
  try {
    const c = JSON.parse(Buffer.from(m[1], "base64url").toString("utf8")) as { agent?: unknown; user?: unknown; exp?: unknown };
    if (typeof c.agent !== "string" || !c.agent || typeof c.user !== "string" || typeof c.exp !== "number" || !Number.isFinite(c.exp)) return undefined;
    return { agent: c.agent, user: c.user, exp: c.exp };
  } catch {
    return undefined;
  }
}

export interface LocalTools {
  /** `http://127.0.0.1:<port>` */
  url: string;
  /** Lets a run use its turn token here, for these groups. Returns the function that takes it back. A token that is not a turn token is refused. */
  grant(token: string, groups: string[], api?: string, files?: string[]): () => void;
  close(): Promise<void>;
}

type Call = (agentGuid: string, speaker: string, group: string, command: string, body: Record<string, unknown>) => Promise<{ status: number; text: string }>;

export async function startLocalTools(o: { call: Call; now?: () => number; bodyTimeoutMs?: number; maxConcurrentPerToken?: number }): Promise<LocalTools> {
  const now = o.now ?? Date.now;
  const maxConcurrent = o.maxConcurrentPerToken ?? 4;
  const running = new Map<string, number>();
  let hostOk = new Set<string>();
  const grants = new Map<string, { agent: string; user: string; exp: number; groups: Set<string>; refs: number; api?: string; files: string[] }>();
  // The same failure again and again in one turn is told once more with a stop: the agent says it could not be done instead of paying for more tries.
  // Per turn token. After three identical failures of a tool in a row, the tool is NOT run again in that turn: the answer is a fixed "stopped" text.
  const streaks = new Map<string, { tool: string; key: string; n: number }>();
  const MAX_SAME_FAILURE = 3;
  const STOPPED = "Stopped: this tool failed three times in a row with the same answer, so it is not run again in this turn. Tell the person it could not be done. Do not say it was done.";
  const stopped = (bearer: string, tool: string): boolean => {
    const s = streaks.get(bearer);
    return !!s && s.tool === tool && s.n >= MAX_SAME_FAILURE;
  };
  const withStop = (bearer: string, tool: string, status: number, text: string): string => {
    if (status < 500) return (streaks.delete(bearer), text);
    const key = `${tool}|${status}|${text}`;
    const s = streaks.get(bearer);
    const n = s && s.key === key ? s.n + 1 : 1;
    streaks.set(bearer, { tool, key, n });
    return text;
  };
  const answer = (res: http.ServerResponse, status: number, text: string) => {
    res.writeHead(status, { "content-type": "text/plain; charset=utf-8" });
    res.end(text);
  };

  const server = http.createServer({ connectionsCheckingInterval: Math.max(100, Math.min(1000, (o.bodyTimeoutMs ?? 10_000) / 2)) }, (req, res) => {
    // The shape of the request first: nothing else of it is looked at until it is `POST /tool/<group>/<command>`.
    // `/tool/<group>/<command>`, and the one path of the web fetch tool, which the command sends as `/web/fetch`.
    const m = /^\/tool\/([a-z][a-z0-9-]{0,40})\/([a-z][a-z0-9-]{0,40})$/.exec(req.url ?? "") ?? (req.url === "/web/fetch" ? ["", "web", "fetch"] : /^\/receipts\/(totals|file)$/.exec(req.url ?? "") ? ["", "receipts", (req.url ?? "").slice("/receipts/".length)] : null);
    if (req.method !== "POST") return answer(res, 405, "POST only");
    if (!m) return answer(res, 404, "not found");
    const bearer = /^Bearer (\S+)$/.exec(String(req.headers.authorization ?? ""))?.[1];
    // Only the loopback address of this server is a Host it answers to: a page in a browser, or a name that points here, is not.
    if (!hostOk.has(String(req.headers.host ?? "").toLowerCase())) return answer(res, 403, "not this host");
    const g = bearer ? grants.get(bearer) : undefined;
    if (!bearer || !g || g.exp * 1000 <= now()) return answer(res, 401, "tonoman is not connected in this turn.");
    const [, group, command] = m;
    if (!g.groups.has(group)) return answer(res, 403, `This agent does not have the ${group} tool.`);
    if ((running.get(bearer) ?? 0) >= maxConcurrent) return answer(res, 429, "Too many calls at the same time. Try again in a moment.");
    // The call counts from here, not from when its body has been read: a slow body is a call too. It is given back when the connection of the call ends.
    running.set(bearer, (running.get(bearer) ?? 0) + 1);
    res.once("close", () => {
      const n = (running.get(bearer) ?? 1) - 1;
      if (n > 0) running.set(bearer, n);
      else running.delete(bearer);
    });
    if (stopped(bearer, `${group}/${command}`)) return answer(res, 500, STOPPED);
    const chunks: Buffer[] = [];
    let n = 0;
    let over = false;
    req.on("data", (c: Buffer) => {
      n += c.length;
      if (n > MAX_BODY) {
        if (!over) {
          over = true;
          answer(res, 413, "The request is too large.");
          req.destroy();
        }
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (over) return;
      let body: unknown;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      } catch {
        return answer(res, 400, "The request is not JSON.");
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) return answer(res, 400, "The request is not a JSON object.");
      turn
        .run({ token: bearer, api: g.api, files: g.files }, () => o.call(g.agent, g.user, group, command, body as Record<string, unknown>))
        .then((r) => answer(res, r.status, withStop(bearer, `${group}/${command}`, r.status, r.text)))
        .catch((e) => {
          // The agent gets the fixed sentence of the failure's class. The worker's log has the class and the name; the scrubbed text is marked sensitive-local.
          const cls = classOf(e);
          console.log(`worker: tool ${group} ${command} failed: class=${cls} name=${e instanceof Error ? e.name : "?"} [sensitive-local] ${scrubbedText(e)}`);
          answer(res, 500, withStop(bearer, `${group}/${command}`, 500, `The tool failed. ${FAILURE_SENTENCE[cls]} Nothing was changed by this answer.`));
        });
    });
    req.on("error", () => res.destroy());
  });
  // A body that does not arrive in time ends the connection: a slow one does not hold the server.
  server.requestTimeout = o.bodyTimeoutMs ?? 10_000;
  server.headersTimeout = Math.min(server.requestTimeout, 10_000);
  await new Promise<void>((ok, no) => (server.once("error", no), server.listen(0, "127.0.0.1", ok)));
  const port = (server.address() as AddressInfo).port;
  hostOk = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);

  return {
    url: `http://127.0.0.1:${port}`,
    grant(token, groups, api, files) {
      const c = claimsOf(token);
      if (!c) throw new Error("not a turn token");
      // A turn may run its harness more than once at the same time (a repair, a second step): the token works until the LAST of its runs has ended.
      const had = grants.get(token);
      if (had) {
        had.refs++;
        for (const g of groups) had.groups.add(g);
        for (const x of files ?? []) if (!had.files.includes(x)) had.files.push(x);
      } else grants.set(token, { ...c, groups: new Set(groups), refs: 1, api, files: files ?? [] });
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const g = grants.get(token);
        if (g && --g.refs <= 0) (grants.delete(token), streaks.delete(token));
      };
    },
    async close() {
      grants.clear();
      server.closeAllConnections();
      await new Promise<void>((ok) => server.close(() => ok()));
    },
  };
}
