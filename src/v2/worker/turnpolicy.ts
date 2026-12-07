// The tenant's policy gate for a turn on a v2 worker (POLICY-AGENT-GATE in Tonoman Cloud's policy.md; Cloud #401).
//
// A v2 worker holds no pool credential, so it cannot call the registry's system route. It asks Cloud's turn route
// `POST /v1/turn/policy-gate` with the turn token. The agent and the person are the token's own. `admit` runs this
// as step 2, so Slack, Teams and the runtime's own messages are gated in the one place v1 gates them.
//
// A "yes" is remembered for a minute, so a busy conversation does not ask at each message. A "no" is not, so
// acknowledging in the Hub opens the agent on the next message. If Cloud cannot be asked, nobody is let through on a guess.
import { POLICY_GATE_UNREACHABLE, type PolicyVerdict } from "../../worker/policygate";

/** Where Cloud is, and the token of this one turn. Both come with the work item; a runtime without Cloud has neither, so it has no gate. */
export interface TurnCloud {
  apiUrl: string;
  token: string;
}

export interface TurnPolicyOptions {
  fetchImpl?: typeof fetch;
  okForMs?: number;
  now?: () => number;
}

/** The check for a turn. The cache is shared by every turn the gate serves, keyed by Cloud, agent and person (never the token). */
export function turnPolicyGate(o: TurnPolicyOptions = {}) {
  const f = o.fetchImpl ?? fetch;
  const now = o.now ?? Date.now;
  const okFor = o.okForMs ?? 60_000;
  const cleared = new Map<string, number>();
  return async (cloud: TurnCloud, agent: string, user: string): Promise<PolicyVerdict> => {
    const base = cloud.apiUrl.replace(/\/+$/, "");
    const key = `${base}\u0000${agent}\u0000${user}`;
    const until = cleared.get(key);
    if (until !== undefined && until > now()) return { ok: true };
    try {
      const r = await f(`${base}/v1/turn/policy-gate`, { method: "POST", headers: { authorization: `Bearer ${cloud.token}` }, signal: AbortSignal.timeout(10_000) });
      if (!r.ok) return { ok: false, notice: POLICY_GATE_UNREACHABLE };
      const j = (await r.json()) as { ok?: boolean; notice?: string };
      if (j.ok === true) {
        cleared.set(key, now() + okFor);
        if (cleared.size > 5000) for (const [k, t] of cleared) if (t <= now()) cleared.delete(k);
        return { ok: true };
      }
      return { ok: false, notice: j.notice || POLICY_GATE_UNREACHABLE };
    } catch {
      return { ok: false, notice: POLICY_GATE_UNREACHABLE };
    }
  };
}
