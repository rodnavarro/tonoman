// The MCP servers that a job brings (docs/v2/contract.md, "MCP servers of a job"): `mcpServers: [{ name, url, headers }]` on POST /v1/jobs.
import * as dns from "node:dns";
import * as net from "node:net";

// One check, used by runtime-api when the job is made and again by the worker before it writes the file. An error names the server and the rule, never a value:
// a header value is a credential.

export interface McpHttpServer {
  name: string;
  url: string;
  headers: Record<string, string>;
}
export const MAX_MCP_SERVERS = 5;
const MAX_HEADERS = 5;
const MAX_URL = 2048;
const MAX_HEADER_VALUE = 4096;

/** `http` is allowed only for an address on this machine. */
const LOCAL_HTTP = new Set(["localhost", "127.0.0.1", "host.containers.internal"]);
/** Addresses of a cloud's metadata service: they hold the credentials of the machine. They are never reachable by a job. */
const METADATA_HOSTS = new Set(["metadata.google.internal", "metadata", "100.100.100.200", "fd00:ec2::254", "[fd00:ec2::254]"]);
const FORBIDDEN_HEADERS = new Set(["host", "content-length", "content-type", "connection", "transfer-encoding", "upgrade", "te", "trailer", "keep-alive", "cookie", "set-cookie"]);

/** The metadata address, in any form: `169.254.x.x` (the whole link-local range), and an IPv4 address inside an IPv6 one. `new URL` has already made `http://2852039166/` into dotted form. */
function isMetadataHost(host: string): boolean {
  const h = host.toLowerCase();
  if (METADATA_HOSTS.has(h)) return true;
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^\[(::ffff:)?(a9fe|169\.254)[:.]/.test(h)) return true; // [::ffff:169.254.169.254] and [::ffff:a9fe:a9fe]
  return false;
}

/** The operator's list for `TONOMAN_JOB_MCP_ALLOWED_HOSTS` (runtime-api's env only): exact host names, lower case, no dot at the end. It only widens `http`. */
export interface McpRules {
  allowedHttpHosts?: readonly string[];
}

const SETTING = "TONOMAN_JOB_MCP_ALLOWED_HOSTS";
const PLAIN_HOST = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;

/** Reads the setting at start. A bad value throws, and the message names the setting (never a job's data). Empty or unset: no host. */
export function parseAllowedHosts(v: string | undefined): string[] {
  if (v === undefined || v.trim() === "") return [];
  const out: string[] = [];
  for (const raw of v.split(",")) {
    const h = raw.trim().toLowerCase().replace(/\.+$/, "");
    if (!h || h.length > 253 || !PLAIN_HOST.test(h)) throw new Error(`${SETTING}: "${raw.trim().slice(0, 60)}" is not a plain host name (a comma list of exact names: no wildcard, scheme, port, path or brackets)`);
    if (isMetadataHost(h)) throw new Error(`${SETTING}: "${h}" is a cloud metadata address, which is never allowed`);
    if (!out.includes(h)) out.push(h);
  }
  return out;
}

export type McpCheck = { ok: true; servers: McpHttpServer[] } | { ok: false; error: string };

export function validateMcpServers(v: unknown, rules: McpRules = {}): McpCheck {
  const allowed = new Set(rules.allowedHttpHosts ?? []);
  if (!Array.isArray(v)) return { ok: false, error: "mcpServers must be a list" };
  if (v.length < 1 || v.length > MAX_MCP_SERVERS) return { ok: false, error: `mcpServers must have 1 to ${MAX_MCP_SERVERS} servers` };
  const names = new Set<string>();
  const out: McpHttpServer[] = [];
  for (const [i, raw] of v.entries()) {
    const at = `mcpServers[${i}]`;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: `${at} must be an object` };
    const s = raw as Record<string, unknown>;
    for (const k of Object.keys(s)) if (!["name", "url", "headers"].includes(k)) return { ok: false, error: `${at}: "${k}" is not known (name, url, headers)` };
    if (typeof s.name !== "string" || !/^[A-Za-z0-9_-]{1,40}$/.test(s.name)) return { ok: false, error: `${at}.name must be 1 to 40 letters, digits, "_" or "-"` };
    if (names.has(s.name.toLowerCase())) return { ok: false, error: `${at}.name is used twice` };
    names.add(s.name.toLowerCase());
    if (typeof s.url !== "string" || s.url.length > MAX_URL) return { ok: false, error: `${at} (${s.name}): url is missing or too long` };
    let u: URL;
    try {
      u = new URL(s.url);
    } catch {
      return { ok: false, error: `${at} (${s.name}): url is not a valid address` };
    }
    // A name with a dot at its end is the same name (`metadata.google.internal.`).
    const host = u.hostname.replace(/\.+$/, "");
    if (u.username || u.password) return { ok: false, error: `${at} (${s.name}): url must not hold a user name or a password; use headers` };
    if (u.protocol !== "https:" && !(u.protocol === "http:" && (LOCAL_HTTP.has(host) || allowed.has(host)))) return { ok: false, error: `${at} (${s.name}): url must be https (http only for localhost, host.containers.internal or a host the operator allowed)` };
    if (isMetadataHost(host)) return { ok: false, error: `${at} (${s.name}): url points at a cloud metadata address, which is refused` };
    const headers: Record<string, string> = {};
    if (s.headers !== undefined) {
      if (!s.headers || typeof s.headers !== "object" || Array.isArray(s.headers)) return { ok: false, error: `${at} (${s.name}): headers must be an object` };
      const entries = Object.entries(s.headers as Record<string, unknown>);
      if (entries.length > MAX_HEADERS) return { ok: false, error: `${at} (${s.name}): at most ${MAX_HEADERS} headers` };
      for (const [k, val] of entries) {
        if (!/^[A-Za-z][A-Za-z0-9-]{0,63}$/.test(k) || FORBIDDEN_HEADERS.has(k.toLowerCase()) || k.toLowerCase().startsWith("proxy-")) return { ok: false, error: `${at} (${s.name}): the header name "${k.slice(0, 40)}" is not allowed` };
        // eslint-disable-next-line no-control-regex
        if (typeof val !== "string" || val.length < 1 || val.length > MAX_HEADER_VALUE || /[\u0000-\u001f\u007f]/.test(val)) return { ok: false, error: `${at} (${s.name}): the value of header "${k}" must be 1 to ${MAX_HEADER_VALUE} characters of text on one line` };
        headers[k] = val;
      }
    }
    out.push({ name: s.name, url: u.toString(), headers });
  }
  return { ok: true, servers: out };
}

/** The part of the servers that goes into the idempotency hash: names and addresses, never a header. */
export const mcpIdentity = (servers: McpHttpServer[]): { name: string; url: string }[] => servers.map((s) => ({ name: s.name, url: s.url })).sort((a, b) => (a.name < b.name ? -1 : 1));

// --- connect time: what a NAME resolves to (cloud#429) ---------------------------------------------------------------------------------------------
// validateMcpServers refuses the metadata ADDRESSES and names it knows. A name of the app's own (or an attacker's) can still point at one:
// `169.254.169.254.nip.io` resolves to the metadata address. So the worker resolves each name just before the run and refuses a name that
// resolves to the metadata address or to any link-local address. A private or loopback address stays allowed on purpose (the app is trusted).
// Not covered: a name that answers differently at the moment Claude Code connects (DNS rebinding). That needs the connection to be made by the
// worker itself, through a proxy that pins the address; it is a later hardening.

/** The 16 bytes of an IPv6 address (with an embedded dotted IPv4 tail allowed), or null. */
function ipv6Bytes(a: string): number[] | null {
  if (!net.isIPv6(a)) return null;
  let s = a.toLowerCase();
  const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (tail) {
    const o = tail[1].split(".").map(Number);
    s = s.slice(0, -tail[1].length) + ((o[0] << 8) | o[1]).toString(16) + ":" + ((o[2] << 8) | o[3]).toString(16);
  }
  const [head, rest] = s.split("::");
  const h = head ? head.split(":") : [];
  const r = rest === undefined ? [] : rest ? rest.split(":") : [];
  const zeros = rest === undefined ? [] : Array(8 - h.length - r.length).fill("0");
  const groups = [...h, ...zeros, ...r].map((g) => parseInt(g, 16));
  if (groups.length !== 8 || groups.some((g) => Number.isNaN(g))) return null;
  return groups.flatMap((g) => [g >> 8, g & 255]);
}

/** PURE: an address that a job's MCP server may never be at: the metadata addresses, the whole IPv4 link-local range 169.254.0.0/16, and IPv6 link-local fe80::/10. */
export function isRefusedAddress(address: string): boolean {
  const a = address.trim().replace(/^\[|\]$/g, "");
  const v4 = (o: number[]) => (o[0] === 169 && o[1] === 254) || (o[0] === 100 && o[1] === 100 && o[2] === 100 && o[3] === 200);
  if (net.isIPv4(a)) return v4(a.split(".").map(Number));
  const b = ipv6Bytes(a);
  if (!b) return false;
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0x80) return true; // fe80::/10
  if (b[0] === 0xfd && b[1] === 0x00 && b[2] === 0x0e && b[3] === 0xc2 && b.slice(4, 14).every((x) => x === 0) && b[14] === 0x02 && b[15] === 0x54) return true; // fd00:ec2::254
  const zero = (from: number, to: number) => b.slice(from, to).every((x) => x === 0);
  if (zero(0, 10) && b[10] === 0xff && b[11] === 0xff) return v4(b.slice(12)); // ::ffff:a.b.c.d (IPv4-mapped)
  if (zero(0, 12)) return v4(b.slice(12)); // ::a.b.c.d (the old IPv4-compatible form)
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && zero(4, 12)) return v4(b.slice(12)); // 64:ff9b::/96 (NAT64): a gateway turns it into the IPv4 address
  if (b[0] === 0x20 && b[1] === 0x02) return v4(b.slice(2, 6)); // 2002::/16 (6to4): the IPv4 address is in the next 32 bits
  return false;
}

export interface ResolvedProblem {
  name: string;
  why: "refused_address";
}

/** Resolves the host of each server (not one that is an address already: that was checked) and names the servers that are at a refused address. A name that does not resolve, or a lookup
 *  that takes too long, is not a problem here: a server that cannot be reached is found by the harness's own check, and the job does not wait for DNS. */
export async function resolvedProblems(
  servers: { name: string; url: string }[],
  lookup: (host: string) => Promise<{ address: string }[]> = (h) => dns.promises.lookup(h, { all: true }),
  timeoutMs = 5000,
): Promise<ResolvedProblem[]> {
  const checked = await Promise.all(
    servers.map(async (s): Promise<ResolvedProblem | null> => {
      const host = new URL(s.url).hostname.replace(/\.+$/, "").replace(/^\[|\]$/g, "");
      if (net.isIP(host)) return null;
      let timer: NodeJS.Timeout | undefined;
      try {
        const found = await Promise.race([lookup(host), new Promise<never>((_, no) => (timer = setTimeout(() => no(new Error("slow")), timeoutMs)))]);
        return found.some((f) => isRefusedAddress(f.address)) ? { name: s.name, why: "refused_address" } : null;
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
      }
    }),
  );
  return checked.filter((x): x is ResolvedProblem => x !== null);
}
