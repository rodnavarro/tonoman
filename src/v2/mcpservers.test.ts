import { describe, it, expect } from "vitest";
import { validateMcpServers, mcpIdentity, parseAllowedHosts, MAX_MCP_SERVERS } from "./mcpservers";

const ok = (over: Record<string, unknown> = {}) => ({ name: "crm", url: "https://crm.example.test/mcp", headers: { Authorization: "Bearer abc" }, ...over });

describe("validateMcpServers", () => {
  it("accepts https servers with headers, and http for this machine", () => {
    const r = validateMcpServers([ok(), ok({ name: "local", url: "http://localhost:9000/mcp", headers: undefined }), ok({ name: "host", url: "http://host.containers.internal:8080/mcp" }), ok({ name: "lo", url: "http://127.0.0.1:1/x" })]);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.servers.map((s) => s.name)).toEqual(["crm", "local", "host", "lo"]);
  });
  it("at most 5 servers, at least 1, a list", () => {
    expect(validateMcpServers([])).toMatchObject({ ok: false });
    expect(validateMcpServers("x")).toMatchObject({ ok: false });
    expect(validateMcpServers(Array.from({ length: MAX_MCP_SERVERS }, (_, i) => ok({ name: "s" + i }))).ok).toBe(true);
    expect(validateMcpServers(Array.from({ length: MAX_MCP_SERVERS + 1 }, (_, i) => ok({ name: "s" + i }))).ok).toBe(false);
  });
  it("a name is a plain name, and not used twice (any case)", () => {
    for (const name of ["", "a b", "a/b", "../x", "x".repeat(41), "naïve", 5, null]) expect(validateMcpServers([ok({ name })]).ok, String(name)).toBe(false);
    expect(validateMcpServers([ok({ name: "A" }), ok({ name: "a" })]).ok).toBe(false);
  });
  it("a url is https, or http for localhost, 127.0.0.1 and host.containers.internal only; with no user or password; and not a metadata address in any form", () => {
    const bad = [
      "http://crm.example.test/mcp", "ftp://x.example/mcp", "file:///etc/passwd", "javascript:1", "not a url", "https://user:pw@crm.example.test/mcp", "https://:pw@crm.example.test/mcp",
      "http://169.254.169.254/latest/meta-data", "https://169.254.169.254/", "https://169.254.1.1/", "http://2852039166/", "http://0xa9fea9fe/", "http://0251.0376.0251.0376/",
      "https://[fd00:ec2::254]/", "https://[::ffff:169.254.169.254]/", "https://[::ffff:a9fe:a9fe]/", "https://metadata.google.internal/computeMetadata/v1/", "https://100.100.100.200/", "https://metadata/", "https://metadata.google.internal./", "https://metadata./", "https://169.254.169.254./", "https://metadata.google.internal.../",
      "http://localhost.evil.example/mcp", "http://127.0.0.1.evil.example/mcp", "https://x.example/" + "a".repeat(3000),
    ];
    for (const url of bad) expect(validateMcpServers([ok({ url })]).ok, url.slice(0, 60)).toBe(false);
  });
  it("a name with a dot at its end is the same name: localhost. is local, and metadata names with a dot are still refused", () => {
    expect(validateMcpServers([ok({ url: "http://localhost./mcp" })]).ok).toBe(true);
    expect(validateMcpServers([ok({ url: "http://crm.example.test./mcp" })]).ok).toBe(false);
  });
  it("headers: at most 5, a plain name that is not a transport header, a one-line value", () => {
    expect(validateMcpServers([ok({ headers: { "X-Api-Key": "k" } })]).ok).toBe(true);
    for (const headers of [{ Host: "x" }, { "Content-Length": "1" }, { "Proxy-Authorization": "x" }, { Cookie: "a=b" }, { "bad name": "x" }, { Authorization: "" }, { Authorization: "a\nb" }, { Authorization: "a\r\nX: y" }, { Authorization: 5 }, { Authorization: "x".repeat(4097) }, [], "x", Object.fromEntries(Array.from({ length: 6 }, (_, i) => ["X-H" + i, "v"]))]) {
      expect(validateMcpServers([ok({ headers })]).ok, JSON.stringify(headers).slice(0, 50)).toBe(false);
    }
  });
  it("an unknown field is refused, and an error never holds a header value", () => {
    const secret = "SECRET-HEADER-VALUE-123";
    const cases = [ok({ extra: 1, headers: { Authorization: secret } }), ok({ url: "ftp://x.example", headers: { Authorization: secret } }), ok({ headers: { "bad name": secret } }), ok({ headers: { Authorization: secret + "\n" } })];
    for (const c of cases) {
      const r = validateMcpServers([c]);
      expect(r.ok).toBe(false);
      expect(JSON.stringify(r)).not.toContain("SECRET");
    }
  });
  it("the identity (what the idempotency hash covers) has names and addresses, sorted, and no header", () => {
    const r = validateMcpServers([ok({ name: "b", headers: { Authorization: "x" } }), ok({ name: "a" })]);
    if (!r.ok) throw new Error("not ok");
    expect(mcpIdentity(r.servers)).toEqual([{ name: "a", url: "https://crm.example.test/mcp" }, { name: "b", url: "https://crm.example.test/mcp" }]);
    expect(JSON.stringify(mcpIdentity(r.servers))).not.toContain("Authorization");
  });
});

describe("TONOMAN_JOB_MCP_ALLOWED_HOSTS: the operator widens http for exact host names", () => {
  const http = (host: string) => [{ name: "svc", url: `http://${host}:8080/mcp`, headers: {} }];
  it("is off by default: http to a service name is refused; the same name in the list passes; another name stays refused", () => {
    expect(validateMcpServers(http("crm-svc")).ok).toBe(false);
    expect(validateMcpServers(http("crm-svc"), { allowedHttpHosts: ["crm-svc"] }).ok).toBe(true);
    expect(validateMcpServers(http("other-svc"), { allowedHttpHosts: ["crm-svc"] }).ok).toBe(false);
    expect(validateMcpServers(http("crm-svc.evil.example"), { allowedHttpHosts: ["crm-svc"] }).ok).toBe(false); // exact, never a suffix or a prefix
    // A listed name is matched whole: not as the end, the start or a part of another name.
    for (const host of ["evil.crm-svc", "xcrm-svc", "crm-svc-x", "crm-svc.evil.example", "my-crm-svc-1", "crm", "svc"]) {
      expect(validateMcpServers(http(host), { allowedHttpHosts: ["crm-svc"] }).ok, host).toBe(false);
    }
    expect(validateMcpServers(http("CRM-SVC."), { allowedHttpHosts: ["crm-svc"] }).ok).toBe(true); // case and a dot at the end do not matter
  });
  it("only widens http: https is as before, and a metadata or link-local host is refused even when it is listed", () => {
    expect(validateMcpServers([{ name: "a", url: "https://crm.example.test/mcp", headers: {} }], { allowedHttpHosts: ["crm-svc"] }).ok).toBe(true);
    for (const host of ["metadata.google.internal", "169.254.169.254", "169.254.1.1", "metadata"]) {
      expect(validateMcpServers(http(host), { allowedHttpHosts: [host] }).ok, host).toBe(false);
    }
  });
  it("parses the setting: plain names, lower case, dots at the end dropped; a bad value names the setting and stops the start", () => {
    expect(parseAllowedHosts(undefined)).toEqual([]);
    expect(parseAllowedHosts("")).toEqual([]);
    expect(parseAllowedHosts(" Crm-Svc. , docs.ns.svc.cluster.local ,crm-svc")).toEqual(["crm-svc", "docs.ns.svc.cluster.local"]);
    for (const bad of ["*", "*.svc", "a,,b", "crm svc", "http://crm-svc", "crm-svc:8080", "crm-svc/x", "[::1]", "metadata.google.internal", "metadata", "169.254.169.254", "169.254.0.7", "-bad", "a..b", "x".repeat(300)]) {
      expect(() => parseAllowedHosts(bad), bad).toThrow(/TONOMAN_JOB_MCP_ALLOWED_HOSTS/);
    }
    expect(() => parseAllowedHosts("10.0.0.5")).not.toThrow(); // a private address is the operator's call
  });
});
