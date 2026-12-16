// The context note of a v2 turn (docs/v2/contract.md, "The context note on a v2 worker"). A v2 worker never runs the second-brain sync, so it never built the note that v1 gives an agent at the start of a turn.
// This builds it for each turn from what Tonoman Cloud says for THAT turn's token: the agent's name, the organization's time zone, the accounts the speaker may use (their own and the shared ones), the skills
// of the agent, and the vaults the speaker may reach. The text of the first parts is v1's own (`contextNote`, `skillsNote`): this file asks Cloud and puts the parts together, and nothing is kept between turns.
import type { AgentConfig } from "../../config";
import { cleanText } from "../../cleantext";
import { contextNote, type ConnectionNote } from "../../worker/secondbrain";
import { skillsNote } from "../../worker/localtools";
import { classOf } from "../../toolfailure";
import type { Connection } from "./connections";
import { promptBlocks, ALL_TOOLS, type AllowedTools } from "../../worker/promptblocks";

/** The kinds of account the connection routes know. In the code, never read from an answer. */
export const ACCOUNT_KINDS = ["plaud", "google", "ics"] as const;
const MAX_PER_KIND = 10;
/** A status that the note may print. Anything else is "unknown": a word from Cloud's answer never goes into the prompt as it is. */
const STATUSES = new Set(["connected", "expired", "revoked", "pending", "error", "disconnected", "needs_reauth"]);

export function createTurnNote(o: {
  token: () => string | undefined;
  connections: { list(token: string, kind: string): Promise<Connection[]> };
  /** The vaults block for this turn (vaultnote.ts), given the ids of the agent's second brains. */
  vaultNote: (secondbrainIds: string[]) => Promise<string>;
  describeSkill: (skill: string) => string | undefined;
  log?: (s: string) => void;
  /** The tools this turn allows (promptblocks.ts). The accounts, the skills and the vaults speak of `tonoman`: not allowed, they are not asked for nor shown. */
  allowed?: () => AllowedTools;
}) {
  return async (cfg: AgentConfig): Promise<string> => {
    // Everything is asked now, at the start, with the token of THIS turn, and in parallel (nothing waits for another).
    const token = o.token();
    const allowed = o.allowed?.() ?? ALL_TOOLS;
    const cli = allowed("tonoman");
    const vaults = cli ? o.vaultNote((cfg.secondbrain ?? []).map((s) => s.id)) : Promise.resolve("");
    const byKind = !cli ? [] : await Promise.all(
      ACCOUNT_KINDS.map(async (kind): Promise<{ kind: string; list?: ConnectionNote[] }> => {
        if (!token) return { kind };
        try {
          const all = await o.connections.list(token, kind);
          const list = all
            .filter((c) => c.kind === kind) // the kind that was asked, whatever the answer holds
            .slice(0, MAX_PER_KIND)
            .map((c) => ({ kind, alias: cleanText(c.alias, 40) || "?", label: cleanText(c.label, 60) || null, status: STATUSES.has(c.status) ? c.status : "unknown" }));
          return { kind, list };
        } catch (e) {
          // The class only: never the message, an address or a token.
          o.log?.(`turn: the ${kind} accounts for the context note could not be read (class ${classOf(e)})`);
          return { kind };
        }
      }),
    );
    const known = byKind.flatMap((k) => k.list ?? []);
    const unreadable = byKind.filter((k) => !k.list).map((k) => k.kind);
    const head = contextNote([], cfg.timezone ?? "", known, cleanText(cfg.displayName), true, { unreadable, zoneOf: "tenant", withTools: cli });
    const parts = await promptBlocks(
      [{ make: () => head }, { needs: "tonoman", make: () => skillsNote(cfg, o.describeSkill) }, { needs: "tonoman", make: () => vaults }],
      allowed,
    );
    return parts.join("\n\n");
  };
}
