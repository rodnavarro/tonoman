// The channel tokens of a Cloud agent come by reference. The roster row carries the refs (`botTokenRef`, `appTokenRef`:
// "<secret>:<key>", a file of the secrets directory the worker has mounted), never a value. The worker reads the files.
// runtime-api does not: it never opens the directory, and no token passes through it.
//
// `registry:<ref>` refs (a Slack app made in the Hub) are not read by the worker: it talks to runtime-api only. runtime-api asks Cloud for the values of its own
// pool's agents (cloud/refs.ts) and sends them in the roster row as `resolved`. A registry ref with no value there gives an empty value, and the agent is left out.
import { parseRef, readMountedSecret } from "../../core/secretref";
import type { RosterRow } from "./rosterrow";

export const DEFAULT_SECRETS_DIR = "/etc/tonoman/secrets";
export const secretsDir = (env: NodeJS.ProcessEnv = process.env) => env.TONOMAN_SECRETS_DIR || DEFAULT_SECRETS_DIR;

export interface CloudTokens {
  bot: string;
  app: string;
}

/**
 * The tokens of each Cloud row that names a ref, by the row's id (its guid). A row with no ref is not in the map: it keeps the
 * old way (the worker's environment). A ref that cannot be read gives "". The log says which ref, never a value.
 */
export async function resolveCloudTokens(rows: RosterRow[], o: { dir?: string; log?: (s: string) => void } = {}): Promise<Map<string, CloudTokens>> {
  const dir = o.dir ?? secretsDir();
  const out = new Map<string, CloudTokens>();
  for (const row of rows) {
    if ((row.source ?? "file") !== "cloud") continue;
    const c = row.config as { botTokenRef?: string | null; appTokenRef?: string | null; channel?: string };
    const read = async (ref: string | null | undefined, slot: "botToken" | "appToken"): Promise<string> => {
      const p = parseRef(ref);
      if (!p) return "";
      if (p.kind === "registry") {
        const v = row.resolved?.[slot];
        if (!v) o.log?.(`secrets: ${row.id}: the registry ref "${ref}" has no value from runtime-api (Cloud did not resolve it)`);
        return v ?? "";
      }
      const v = await readMountedSecret(p.ref, dir);
      if (!v) o.log?.(`secrets: ${row.id}: the ref "${ref}" cannot be read (not mounted, or not a valid ref)`);
      return v;
    };
    if (!parseRef(c.botTokenRef) && !parseRef(c.appTokenRef)) continue;
    out.set(row.id, { bot: await read(c.botTokenRef, "botToken"), app: await read(c.appTokenRef, "appToken") });
  }
  return out;
}
