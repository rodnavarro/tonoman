// Second-brain#699: a platform failure of a turn tells the team (Cloud's alert, through runtime-api), but once per agent and cause an hour, so a
// tool that is down does not send an alert for every message while it stays down.

/** PURE-ISH: `due(agent, cause)` is true the first time, then false for that agent and cause until `windowMs` has passed. */
export function alertLimit(windowMs = 60 * 60_000, now: () => number = Date.now): { due(agent: string, cause: string): boolean } {
  const last = new Map<string, number>();
  return {
    due(agent, cause) {
      const key = `${agent}\u0000${cause}`;
      const t = now();
      const at = last.get(key);
      if (at !== undefined && t - at < windowMs) return false;
      last.set(key, t);
      return true;
    },
  };
}
