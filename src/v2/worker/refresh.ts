// Keeps a worker's turn runtime, and the schedule rows it fills, in step with the roster.
//
// The runtime is built when it is first needed, so a worker that only runs jobs never loads the turn code. But
// a worker whose agents only have scheduled Skills gets no message, so nothing would ever build it, no
// rows would be filled, and no tick would run. So the worker looks at the roster at start and each interval:
// when an agent can take turns (see `canTakeTurns`: a file row with `config.config`, or a Cloud row of a channel the worker can wire), the runtime is built (or checked, and built
// again when the roster changed), which fills the rows of every agent.
import { canTakeTurns, type RosterRow } from "./rosterrow";

/** How often a worker looks at the roster: each 30 s (as v1's `ROSTER_RELOAD_SECONDS`), never faster than 5 s. */
export const DEFAULT_REFRESH_SECONDS = 30;
export function refreshIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.ROSTER_RELOAD_SECONDS);
  return Math.max(5, Number.isFinite(n) && env.ROSTER_RELOAD_SECONDS ? n : DEFAULT_REFRESH_SECONDS) * 1000;
}

export interface RefreshOptions {
  client: { roster(): Promise<{ version: number; agents: RosterRow[] } | null> };
  /** The turn runtime, made on the first call. */
  runtime(): Promise<{ refresh?(): Promise<void> }>;
  intervalMs: number;
  log?: (line: string) => void;
}

/** Starts the refresh and returns a function that stops it. The first look is at once. */
export function startRosterRefresh(o: RefreshOptions): () => void {
  const log = o.log ?? (() => {});
  let stopped = false;
  let running = false;
  const look = async (): Promise<void> => {
    if (stopped || running) return;
    running = true;
    try {
      const roster = await o.client.roster();
      if (roster?.agents.some(canTakeTurns)) await (await o.runtime()).refresh?.();
    } catch (e) {
      log(`roster refresh failed: ${(e as Error).message}`);
    } finally {
      running = false;
    }
  };
  void look();
  const timer = setInterval(() => void look(), o.intervalMs);
  timer.unref();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
