// The per-person Plaud poll on v2 (docs/v2/contract.md, "Per-person polls"). The tick of an agent whose Plaud scope is per person runs as the agent (its token has no person), so it cannot read
// anybody's own login. It starts ONE poll run for each person who has connected Plaud in the Hub: the run's user is their Hub account uuid, so runtime-api mints its turn token for that person and
// Tonoman Cloud's connection routes find their login. Who is told about a recording is the chat id that the agent's `principals` hold for the same account; with none, the person is not polled and
// the tick's result says so (no guess).

export interface PersonRun {
  workflowId: string;
  run: Record<string, unknown>;
}

interface Connection {
  kind?: string;
  scope?: string;
  status?: string;
  accountId?: string | null;
}
interface Principal {
  kind?: string;
  value?: string;
  accountId?: string;
}

/** PURE: the poll runs to start, and the people left out. `cfg` is the agent's roster entry. */
export function personRuns(
  cfg: { connections?: Connection[]; principals?: Principal[] },
  input: { agent: string; copy?: string; notify?: string } & Record<string, unknown>,
): { runs: PersonRun[]; skipped: { accountId: string; why: string }[] } {
  const accounts = [
    ...new Set(
      (cfg.connections ?? [])
        .filter((c) => c.kind === "plaud" && c.scope === "per_person" && c.status === "connected" && typeof c.accountId === "string" && c.accountId)
        .map((c) => c.accountId as string),
    ),
  ].sort();
  const runs: PersonRun[] = [];
  const skipped: { accountId: string; why: string }[] = [];
  for (const accountId of accounts) {
    const chat = (cfg.principals ?? []).find((p) => p.kind === "slack_user_id" && p.accountId === accountId && typeof p.value === "string" && p.value)?.value;
    if (!chat) {
      skipped.push({ accountId, why: "has no chat id on this agent" });
      continue;
    }
    runs.push({
      // The copy is in the id, so two recap copies of one agent each get their own run for the same person.
      workflowId: `plaud-poll:${input.agent}:${input.copy ? input.copy + ":" : ""}${accountId}`,
      // FLAT: the work item's input is this run, and the poll body reads `person`, `notify` and `agent` from the top of it (a nested `input` made every person run fan out again).
      run: { agent: input.agent, skill: "plaud-poll", body: "plaud-poll", user: accountId, ...(input.copy ? { copy: input.copy } : {}), person: accountId, notify: chat },
    });
  }
  return { runs, skipped };
}
