// Whether an agent's own Claude login is there and good, asked of Claude Code itself (second-brain#628). On v2 the runtime is the
// source of truth for a seat agent's login: the login lives on the worker's volume, and Cloud's `auth_state` is only a report of it
// (a sign-in completed in the chat never reached Cloud). Asked once per roster build, never per message.
import { execFile } from "node:child_process";

/** PURE: a status answer that means "signed in": logged in, and a login expiry that is not past (none given counts as not past). */
export function statusSaysSignedIn(raw: string, now: number = Date.now()): boolean {
  try {
    const j = JSON.parse(raw) as { loggedIn?: unknown; loginExpiresAt?: unknown };
    if (j.loggedIn !== true) return false;
    if (typeof j.loginExpiresAt === "string") {
      const t = Date.parse(j.loginExpiresAt);
      if (Number.isFinite(t) && t <= now) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** Runs `claude auth status --json` in one config folder and answers the JSON text ("" when it cannot be run). Nothing is logged:
 *  the answer names the account. */
export function claudeAuthStatus(configDir: string, timeoutMs = 20_000): Promise<string> {
  return new Promise((resolve) => {
    execFile("claude", ["auth", "status", "--json"], { env: { ...process.env, CLAUDE_CONFIG_DIR: configDir }, timeout: timeoutMs }, (_e, stdout) =>
      resolve(String(stdout ?? "")),
    );
  });
}

/** The agents (by id) whose own login is signed in, of those given. A check that fails counts as not signed in. */
export async function signedInAgents(ids: string[], configDirOf: (id: string) => string, status: (dir: string) => Promise<string> = claudeAuthStatus): Promise<Set<string>> {
  const out = new Set<string>();
  await Promise.all(ids.map(async (id) => (statusSaysSignedIn(await status(configDirOf(id)).catch(() => "")) ? out.add(id) : undefined)));
  return out;
}
