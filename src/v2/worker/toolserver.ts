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
import type { AddressInfo } from "node:net";

const MAX_BODY = 1_000_000;
const turnToken = new AsyncLocalStorage<string>();

/** The turn token of the tool call that is running (a tool uses it for the calls it makes to Tonoman Cloud), or undefined. */
export function currentTurnToken(): string | undefined {
  return turnToken.getStore();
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
  grant(token: string, groups: string[]): () => void;
  close(): Promise<void>;
}

type Call = (agentGuid: string, speaker: string, group: string, command: string, body: Record<string, unknown>) => Promise<{ status: number; text: string }>;

export async function startLocalTools(o: { call: Call; now?: () => number }): Promise<LocalTools> {
  const now = o.now ?? Date.now;
  const grants = new Map<string, { agent: string; user: string; exp: number; groups: Set<string> }>();
  const answer = (res: http.ServerResponse, status: number, text: string) => {
    res.writeHead(status, { "content-type": "text/plain; charset=utf-8" });
    res.end(text);
  };

  const server = http.createServer((req, res) => {
    // The shape of the request first: nothing else of it is looked at until it is `POST /tool/<group>/<command>`.
    const m = /^\/tool\/([a-z][a-z0-9-]{0,40})\/([a-z][a-z0-9-]{0,40})$/.exec(req.url ?? "");
    if (req.method !== "POST") return answer(res, 405, "POST only");
    if (!m) return answer(res, 404, "not found");
    const bearer = /^Bearer (\S+)$/.exec(String(req.headers.authorization ?? ""))?.[1];
    const g = bearer ? grants.get(bearer) : undefined;
    if (!bearer || !g || g.exp * 1000 <= now()) return answer(res, 401, "tonoman is not connected in this turn.");
    const [, group, command] = m;
    if (!g.groups.has(group)) return answer(res, 403, `This agent does not have the ${group} tool.`);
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
      turnToken
        .run(bearer, () => o.call(g.agent, g.user, group, command, body as Record<string, unknown>))
        .then((r) => answer(res, r.status, r.text))
        .catch(() => answer(res, 500, "The tool failed. Nothing was changed by this answer."));
    });
    req.on("error", () => res.destroy());
  });
  await new Promise<void>((ok, no) => (server.once("error", no), server.listen(0, "127.0.0.1", ok)));

  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    grant(token, groups) {
      const c = claimsOf(token);
      if (!c) throw new Error("not a turn token");
      grants.set(token, { ...c, groups: new Set(groups) });
      return () => void grants.delete(token);
    },
    async close() {
      grants.clear();
      server.closeAllConnections();
      await new Promise<void>((ok) => server.close(() => ok()));
    },
  };
}
