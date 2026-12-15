// The raw text of an error, scrubbed, for the worker's LOG only (never for a reply: a reply uses the fixed sentence of the failure's class, toolfailure.ts). A scrub is a deny list and can miss a shape,
// so the log line that carries it says it is sensitive-local.

/** The text of an error with addresses, hosts, paths, tokens and secret-like words removed, cut to `max` characters. */
export function scrubbedText(e: unknown, max = 200): string {
  const raw = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
  return raw
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<address>")
    .replace(/(?:getaddrinfo\s+)?(?:ENOTFOUND|ECONNREFUSED|EAI_AGAIN|ETIMEDOUT|ECONNRESET|EHOSTUNREACH)\s+\S+/gi, "<network error> <host>")
    .replace(/[\w.-]+@[\w.-]+:\S+/g, "<address>")
    .replace(/(?:token|key|secret|password|pass|pwd|passwd|authorization|apikey)\s*[=:]\s*(?:Bearer\s+)?\S+/gi, "<secret>")
    .replace(/\bBearer\s+\S+/gi, "Bearer <hidden>")
    .replace(/\btt1\.\S+/g, "<hidden>")
    .replace(/\b(?:sk|pk|tok|key|ghp|gho|ghs|xox[a-z])[-_][A-Za-z0-9_-]{4,}/gi, "<hidden>")
    .replace(/\[[\w:.%-]*\](?::\d+)?/g, "<ip>")
    .replace(/(?:[0-9a-f]{0,4}:){2,}[0-9a-f]{0,4}(?::\d+)?/gi, "<ip>")
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, "<ip>")
    .replace(/\b[\w-]+(?:\.[\w-]+)*:\d{2,5}\b/g, "<host>")
    .replace(/(?:[A-Za-z]:)?[\\/](?:[\w.@%+~-]+[\\/])*[\w.@%+~-]*/g, (m) => (m.length > 3 ? "<path>" : m))
    .replace(/\b[A-Za-z0-9_\-+=]{24,}\b/g, "<hidden>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}
