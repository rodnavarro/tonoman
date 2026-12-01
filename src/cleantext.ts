// Text that a person or a tenant wrote, before it goes into a prompt or a log line: Unicode normalized (NFKC), no control, format (bidi, zero width) or separator characters, one line, cut short.
// One function for a vault name, an agent's display name and any other label (v2 worker: vaultnote.ts, the voice flow log).

export function cleanText(s: unknown, max = 80): string {
  const t = String(s ?? "")
    .normalize("NFKC")
    .replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return Array.from(t).slice(0, max).join("");
}
