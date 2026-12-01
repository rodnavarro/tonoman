// A failure said in a short line that is safe to show to the agent and to write in a log: no address, path, token or long secret-looking string. The raw message stays out of every answer.

/** The text of an error without addresses, paths, headers and long tokens, cut to `max` characters. */
export function safeReason(e: unknown, max = 160): string {
  const raw = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
  return raw
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<address>")
    .replace(/\bBearer\s+\S+/gi, "Bearer <hidden>")
    .replace(/\btt1\.\S+/g, "<hidden>")
    .replace(/(?:[A-Za-z]:)?[\\/](?:[\w.@%+~-]+[\\/])*[\w.@%+~-]*/g, (m) => (m.length > 3 ? "<path>" : m))
    .replace(/\b[A-Za-z0-9_\-+=]{24,}\b/g, "<hidden>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}
