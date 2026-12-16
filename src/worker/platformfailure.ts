// Which failures of a tool are the PLATFORM's, not the tool's answer (second-brain#699). A tool that runs and says it has no data is the
// model's to explain; a tool the turn could not use at all is the platform's, and then the person is told one fixed line (messages.ts).

export type PlatformCause = "permission" | "unreachable" | "no_login";

/** One row per cause: what the tool's error text says when the platform, not the tool, failed. */
const CAUSES: { cause: PlatformCause; test: RegExp; mcpOnly?: boolean }[] = [
  { cause: "permission", test: /requested permissions to use .+ but you haven't granted it/i },
  { cause: "no_login", test: /not logged in|please run \/login|invalid api key|authentication_error|oauth token (has )?expired/i },
  { cause: "unreachable", test: /econnrefused|enotfound|etimedout|fetch failed|timed? ?out|connection closed|not connected|mcp error -32\d{3}|server .* (is )?unavailable/i, mcpOnly: true },
];

/** PURE: the platform's cause of a failed tool call, or undefined when the failure (or the answer) is the tool's own. */
export function platformCause(tool: string, output: string | null, isError: boolean): PlatformCause | undefined {
  if (!isError || !output) return undefined;
  for (const c of CAUSES) if ((!c.mcpOnly || tool.startsWith("mcp__")) && c.test.test(output)) return c.cause;
  return undefined;
}
