// What a tool failure is told to the agent: a fixed sentence chosen by the CLASS of the failure, never the text of the error. The class comes from the error's own class, its system code or its name,
// never from its message. The message of an error can hold an address, a path or a secret; nothing of it reaches a reply.

export type FailureClass = "not_connected" | "vault_unreachable" | "write_refused" | "conflict" | "too_large" | "internal";

/** The one sentence for each class. It tells the agent what to do next, and never says anything was done. */
export const FAILURE_SENTENCE: Record<FailureClass, string> = {
  not_connected: "The login or account this needs is not connected. Say so; do not say it was done.",
  vault_unreachable: "The place to file it could not be reached just now. Say so; do not say it was done.",
  write_refused: "The place to file it did not accept the write. Say so; do not say it was done.",
  conflict: "It changed while it was being filed. Try once more later; do not say it was done.",
  too_large: "It is too large. Say so; do not say it was done.",
  internal: "It failed for a reason that cannot be said here. Say so; do not say it was done.",
};

/** A failure that knows its class. Throw this where the cause is known. */
export class ToolFailure extends Error {
  constructor(readonly failureClass: FailureClass, message: string = failureClass) {
    super(message);
    this.name = "ToolFailure";
  }
}

const UNREACHABLE = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH", "EPIPE", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET", "UND_ERR_HEADERS_TIMEOUT"]);
const REFUSED = new Set(["EACCES", "EPERM", "EROFS"]);

/** The class of a failure: by the error's own class, then its system code (also the `cause` of a fetch error), then its name. */
export function classOf(e: unknown): FailureClass {
  if (e instanceof ToolFailure) return e.failureClass;
  const err = e as { code?: unknown; name?: unknown; cause?: unknown } | null;
  for (const c of [err?.code, (err?.cause as { code?: unknown } | undefined)?.code]) {
    if (typeof c === "string") {
      if (UNREACHABLE.has(c)) return "vault_unreachable";
      if (REFUSED.has(c)) return "write_refused";
    }
  }
  if (err?.name === "AbortError" || err?.name === "TimeoutError") return "vault_unreachable";
  return "internal";
}
