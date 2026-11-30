// The channel tokens of a Cloud agent come by reference. The roster row carries the refs (`botTokenRef`, `appTokenRef`:
// "<secret>:<key>", a file of the secrets directory the worker has mounted), never a value. The worker reads the files.
// runtime-api does not: it never opens the directory, and no token passes through it.
//
// `registry:<ref>` refs (a token pasted in the Hub, fetched from Cloud) are not read here yet: they need Cloud's address and
// credential, and a v2 worker talks to runtime-api only. Such a ref gives an empty value, and the agent is left out.
import { parseRef, readMountedSecret } from "../../core/secretref";
import type { RosterRow } from "./runtime";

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
    const read = async (ref: string | null | undefined): Promise<string> => {
      const p = parseRef(ref);
      if (!p) return "";
      if (p.kind === "registry") {
        o.log?.(`secrets: ${row.id}: the ref "${ref}" is a registry ref, which this worker does not read yet`);
        return "";
      }
      const v = await readMountedSecret(p.ref, dir);
      if (!v) o.log?.(`secrets: ${row.id}: the ref "${ref}" cannot be read (not mounted, or not a valid ref)`);
      return v;
    };
    if (!parseRef(c.botTokenRef) && !parseRef(c.appTokenRef)) continue;
    out.set(row.id, { bot: await read(c.botTokenRef), app: await read(c.appTokenRef) });
  }
  return out;
}
