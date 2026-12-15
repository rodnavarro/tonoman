// Pinned connections for the MCP servers of a job (docs/v2/contract.md, "MCP servers of a job"; Tonoman Cloud #429 and #448).
//
// The worker resolves the name of each server ONCE, refuses a refused address (metadata, link-local), and starts a small proxy that listens on 127.0.0.1 only. The harness
// is given the proxy's address in place of the server's. The proxy connects to the address that was checked and to no other, so a name that answers differently at the
// second lookup (DNS rebinding) cannot move the connection. The name stays the server's name for TLS (SNI, certificate) and for the Host header.
//
// What the proxy refuses: a request whose path does not start with this run's random token and the name of a server of the config (the upstream is never taken from a
// request); a redirect (the harness would follow it to the real name, around the pin); and the headers of an answer that point at a name (`Location`, `Content-Location`,
// `Link`, `WWW-Authenticate`). The headers of the job (credentials) are NOT held here: the harness sends them, as before.
import { randomBytes } from "node:crypto";
import * as dns from "node:dns";
import * as http from "node:http";
import * as https from "node:https";
import * as net from "node:net";
import type { AddressInfo } from "node:net";
import { McpServerUnavailable, type McpProblem } from "../../harness/claudecode";
import { isRefusedAddress, type McpHttpServer } from "../mcpservers";

export interface PinnedServers {
  /** The servers as the harness must use them: the same names and headers, and a url on the proxy. */
  servers: McpHttpServer[];
  /** Stops the proxy and ends every connection that is open through it. */
  close(): Promise<void>;
}

/** Headers that belong to one connection, not to the message. */
const HOP_BY_HOP = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade", "host"]);
/** Headers of an answer that name another place: the harness would go there itself. */
const POINTS_ELSEWHERE = new Set(["location", "content-location", "link", "www-authenticate"]);

const bare = (host: string): string => host.replace(/\.+$/, "").replace(/^\[|\]$/g, "");

/** A `lookup` for `net`/`tls` that answers with the addresses that were checked and never asks DNS. */
export function pinnedLookup(addresses: string[]): (host: string, options: dns.LookupOptions, cb: (...a: unknown[]) => void) => void {
  const list = addresses.map((address) => ({ address, family: net.isIP(address) }));
  return (_host, options, cb) => {
    if (options && options.all) cb(null, list);
    else cb(null, list[0].address, list[0].family);
  };
}

/** Resolves each server ONCE and checks the answer. Names only in a problem. */
async function resolveAll(
  servers: McpHttpServer[],
  lookup: (host: string) => Promise<{ address: string }[]>,
  timeoutMs: number,
): Promise<{ addresses: string[][]; problems: McpProblem[] }> {
  const problems: McpProblem[] = [];
  const addresses = await Promise.all(
    servers.map(async (s): Promise<string[]> => {
      const host = bare(new URL(s.url).hostname);
      let found: string[];
      if (net.isIP(host)) found = [host];
      else {
        let timer: NodeJS.Timeout | undefined;
        try {
          const r = await Promise.race([lookup(host), new Promise<never>((_, no) => (timer = setTimeout(() => no(new Error("slow")), timeoutMs)))]);
          found = r.map((x) => x.address);
        } catch {
          found = [];
        } finally {
          clearTimeout(timer);
        }
        if (!found.length) return problems.push({ name: s.name, why: "unresolved" }), [];
      }
      if (found.some((a) => isRefusedAddress(a))) return problems.push({ name: s.name, why: "refused_address" }), [];
      return found;
    }),
  );
  // in the order of the servers, not of the answers
  problems.sort((a, b) => servers.findIndex((s) => s.name === a.name) - servers.findIndex((s) => s.name === b.name));
  return { addresses, problems };
}

/** Resolves and checks the servers, then starts the proxy. Throws `McpServerUnavailable` (names only) when a name does not resolve, or any address of it is refused:
 *  no proxy is started then. The caller closes the result when the run ends. */
export async function pinMcpServers(
  servers: McpHttpServer[],
  lookup: (host: string) => Promise<{ address: string }[]> = (h) => dns.promises.lookup(h, { all: true }),
  timeoutMs = 5000,
  /** Tests only: an extra root to trust for the servers' certificates (the real worker trusts the system's roots). The certificate is always checked against the server's own NAME. */
  tls: { ca?: string } = {},
): Promise<PinnedServers> {
  const { addresses, problems } = await resolveAll(servers, lookup, timeoutMs);
  if (problems.length) throw new McpServerUnavailable(problems);

  const token = randomBytes(18).toString("base64url");
  const byName = new Map(servers.map((s, i) => [s.name, { url: new URL(s.url), pin: pinnedLookup(addresses[i]) }]));
  const active = new Set<http.ClientRequest>();

  const refuse = (res: http.ServerResponse, status: number, text: string) => {
    if (res.headersSent) return void res.destroy();
    res.writeHead(status, { "content-type": "text/plain" });
    res.end(text);
  };

  const server = http.createServer((req, res) => {
    // `/<token>/<name><rest>`: a request line in another form (an absolute url, `//host`) does not start with `/<token>/` and is refused here.
    const m = new RegExp(`^/${token}/([A-Za-z0-9_-]+)(/[^]*|\\?[^]*)?$`).exec(req.url ?? "");
    const target = m ? byName.get(m[1]) : undefined;
    if (!m || !target) return refuse(res, 404, "not found");
    const rest = m[2] === undefined || m[2] === "" ? "/" : m[2].startsWith("?") ? "/" + m[2] : m[2];
    const u = target.url;
    const headers: http.OutgoingHttpHeaders = {};
    for (const [k, v] of Object.entries(req.headers)) if (!HOP_BY_HOP.has(k)) headers[k] = v;
    headers.host = u.host;
    const lib = u.protocol === "https:" ? https : http;
    let up: http.ClientRequest;
    try {
      up = lib.request({ host: bare(u.hostname), port: u.port || (u.protocol === "https:" ? 443 : 80), method: req.method, path: rest, headers, lookup: target.pin as net.LookupFunction, agent: false, ...(tls.ca ? { ca: tls.ca } : {}) });
    } catch {
      return refuse(res, 400, "bad request");
    }
    active.add(up);
    up.on("close", () => active.delete(up));
    up.on("response", (ur) => {
      const status = ur.statusCode ?? 502;
      if (status >= 300 && status < 400 && status !== 304) {
        ur.resume();
        return refuse(res, 502, "the server answered with a redirect, which is not followed");
      }
      const out: http.OutgoingHttpHeaders = {};
      for (const [k, v] of Object.entries(ur.headers)) if (!HOP_BY_HOP.has(k) && !POINTS_ELSEWHERE.has(k)) out[k] = v;
      res.writeHead(status, out);
      ur.pipe(res);
      ur.on("error", () => res.destroy());
    });
    up.on("error", () => refuse(res, 502, "the server could not be reached"));
    res.on("close", () => up.destroy());
    req.on("error", () => up.destroy());
    req.pipe(up);
  });

  await new Promise<void>((ok, no) => (server.once("error", no), server.listen(0, "127.0.0.1", ok)));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/${token}`;
  return {
    servers: servers.map((s) => {
      const u = new URL(s.url);
      return { name: s.name, headers: s.headers, url: `${base}/${s.name}${u.pathname}${u.search}` };
    }),
    close: async () => {
      for (const up of active) up.destroy();
      server.closeAllConnections();
      await new Promise<void>((ok) => server.close(() => ok()));
    },
  };
}
