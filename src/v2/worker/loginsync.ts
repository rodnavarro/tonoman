// An agent's Claude login survives the worker (second-brain#628). The login is a file in the agent's config folder (`.credentials.json`, written by
// `claude auth login` and refreshed by Claude Code itself). A worker's folders go with the pod, so the worker keeps a copy sealed in Tonoman Cloud,
// through runtime-api (cloud/logins.ts), and:
//   - restores it before a turn when the file is missing (a new pod, a node move);
//   - stores it after a sign-in, and after a turn when Claude Code has refreshed it (the file changed);
//   - at start, stores a file that is there when Cloud has none yet (a login made before this existed moves into Cloud with no new sign-in).
// The value is never in a log, an event or an error: a log line names the agent and what happened, nothing else.
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import * as path from "node:path";

/** The login file in an agent's config folder (Claude Code's own name for it). */
export const LOGIN_FILE = ".credentials.json";

export interface LoginStore {
  getLogin(agent: string, person?: string): Promise<string | null>;
  putLogin(agent: string, person: string | undefined, value: string): Promise<boolean>;
}

export interface LoginSync {
  /** Before a turn: the file is missing and Cloud has one, so write it. */
  restore(agent: string, person?: string): Promise<void>;
  /** After a sign-in or a turn: the file changed since it was last kept, so keep it. */
  save(agent: string, person?: string): Promise<void>;
  /** At start: a file with no copy in Cloud is kept; a missing file is restored. */
  adopt(agent: string, person?: string): Promise<void>;
}

const hash = (s: string): string => createHash("sha256").update(s).digest("hex");

export function createLoginSync(o: { store: LoginStore; home: (agent: string, person?: string) => string; log?: (line: string) => void }): LoginSync {
  /** The hash of what Cloud holds, as far as this worker knows, by agent and person. */
  const kept = new Map<string, string>();
  const keyOf = (agent: string, person?: string): string => `${agent}\u0000${person ?? ""}`;
  const fileOf = (agent: string, person?: string): string => path.join(o.home(agent, person), LOGIN_FILE);
  const who = (agent: string, person?: string): string => (person ? `${agent} (a person's login)` : agent);
  const read = async (file: string): Promise<string | undefined> => {
    try {
      return await fs.readFile(file, "utf8");
    } catch {
      return undefined;
    }
  };

  const write = async (file: string, value: string): Promise<void> => {
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    // Whole or not at all: a turn that starts while this writes must never read half a login.
    const tmp = `${file}.restore-${process.pid}-${Date.now()}`;
    await fs.writeFile(tmp, value, { mode: 0o600 });
    await fs.rename(tmp, file);
  };

  const save = async (agent: string, person?: string): Promise<void> => {
    const value = await read(fileOf(agent, person));
    if (!value) return;
    const h = hash(value);
    if (kept.get(keyOf(agent, person)) === h) return;
    if (await o.store.putLogin(agent, person, value)) {
      kept.set(keyOf(agent, person), h);
      o.log?.(`login: kept the Claude login of ${who(agent, person)} in Cloud`);
    }
  };

  const restore = async (agent: string, person?: string): Promise<void> => {
    const file = fileOf(agent, person);
    if (await read(file)) return;
    const value = await o.store.getLogin(agent, person);
    if (!value) return;
    await write(file, value);
    kept.set(keyOf(agent, person), hash(value));
    o.log?.(`login: restored the Claude login of ${who(agent, person)} from Cloud`);
  };

  return {
    restore,
    save,
    async adopt(agent: string, person?: string) {
      const local = await read(fileOf(agent, person));
      if (!local) return restore(agent, person);
      const there = await o.store.getLogin(agent, person);
      if (there === null) return save(agent, person);
      // Both there: the local file wins. It is the one in use, and with one worker per pool nothing else refreshes this login, so a file that differs
      // from Cloud's copy is the newer one (Claude Code refreshed it). Several workers sharing a login would need a newer-wins rule instead.
      kept.set(keyOf(agent, person), hash(there));
      return save(agent, person);
    },
  };
}
