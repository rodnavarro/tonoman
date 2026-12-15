// The `tonoman` command of a v2 turn, made from the turn token alone (docs/v2/contract.md, "The tonoman command in a turn").
//
// In v1 only the brain broker made a turn's `cli` (the folder with `tonoman` on its PATH), and a v2 worker has no broker. A v2 turn had Bash shut and no `tonoman`. Now a run
// of a turn that has a turn token in its harness environment gets `cli = { binDir, env: { TONOMAN_API_URL, TONOMAN_TOKEN } }`: nothing else (no gateway token, no cloud key, no AWS
// name, nothing of the broker). The harness then opens its shell for `tonoman` alone (`Bash(tonoman:*)`, see `shellOf`); without a token the shell stays shut.
import type { TurnEvent, TurnRequest } from "../../core/contracts";
import { installCli } from "../../brains/cli";
import { currentHarnessEnv } from "../../harness/turnharnessenv";
import { turnTokenEnv } from "./harnessenv";
import { claimsOf, turnMedia, type LocalTools } from "./toolserver";

/** PURE: the two variables the turn token gives, checked (the same rule that checks them for the harness environment); undefined when there is no valid pair. */
export function turnCliEnv(harnessEnv: Record<string, string> | undefined): Record<string, string> | undefined {
  const env = turnTokenEnv({ turnToken: harnessEnv?.TONOMAN_TOKEN, cloudApiUrl: harnessEnv?.TONOMAN_API_URL });
  return Object.keys(env).length ? env : undefined;
}

/** Installs the command once (the first call), in `dir`, and gives the folder for a PATH. Readable and runnable by every user, writable by the worker only. */
export function createTurnCli(dir: string, node: string = process.execPath): () => Promise<string> {
  let installed: Promise<string> | undefined;
  return () => (installed ??= installCli(dir, node, true).then((r) => r.binDir, (e) => ((installed = undefined), Promise.reject(e))));
}

/** Wraps the `run` of an agent: a run that is not a run with no tools (lean, mcpOnly), has no `cli` yet, and has a turn token in the harness environment gets the command. */
export function cliRun<A extends unknown[]>(
  run: (req: TurnRequest, ...rest: A) => AsyncIterable<TurnEvent>,
  install: () => Promise<string>,
  /** The worker's own tools (plaud, calendar, meeting-recap): the loopback server, and which groups an agent's skills bring. */
  local?: { tools: () => Promise<LocalTools>; groupsOf: (agentGuid: string) => string[] },
): (req: TurnRequest, ...rest: A) => AsyncIterable<TurnEvent> {
  return async function* (req, ...rest) {
    const env = req.lean || req.mcpOnly || req.cli ? undefined : turnCliEnv(currentHarnessEnv());
    if (env) {
      let binDir: string;
      try {
        binDir = await install();
      } catch (e) {
        // The worker's log says why (the system code); the person's turn gets no path, no token and no error text of the file system.
        console.log(`worker: the tonoman command could not be installed: ${(e as { code?: string }).code ?? (e as Error).name}`);
        throw new Error("the tonoman command could not be installed for this turn");
      }
      // The groups come from the agent the token names, as the roster has it now, never from the request. The grant is taken back when the run ends, however it ends.
      let groups: string[] = [];
      let tools: LocalTools | undefined;
      const claims = local ? claimsOf(env.TONOMAN_TOKEN) : undefined;
      if (local && claims) {
        groups = local.groupsOf(claims.agent);
        if (groups.length) tools = await local.tools();
      }
      const release = tools ? tools.grant(env.TONOMAN_TOKEN, groups, env.TONOMAN_API_URL, turnMedia.getStore()) : undefined;
      try {
        req = { ...req, cli: { binDir, env: tools ? { ...env, TONOMAN_LOCAL_URL: tools.url, TONOMAN_LOCAL_TOOLS: groups.join(",") } : env } };
        yield* run(req, ...rest);
      } finally {
        release?.();
      }
      return;
    }
    yield* run(req, ...rest);
  };
}
