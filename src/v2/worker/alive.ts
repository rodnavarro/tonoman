// A liveness signal for the worker, for a probe that cannot call the worker (it listens on no port).
// The worker touches a file each time it gets an answer from runtime-api (a work item or "nothing
// yet"). `tonoman worker --v2 --alive <maxAgeSeconds>` exits 0 when that file is fresh and 1 when it
// is old or missing. A worker that cannot reach runtime-api stops touching it, so the probe fails.
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/** Where the file is: `$TONOMAN_ALIVE_FILE`, else `$HOME/.tonoman-alive`. */
export function alivePath(env: NodeJS.ProcessEnv = process.env): string {
  return env.TONOMAN_ALIVE_FILE || path.join(env.HOME || os.homedir(), ".tonoman-alive");
}

/** Makes the file fresh. It never throws: a signal that cannot be written must not stop the worker. */
export async function touchAlive(file: string = alivePath()): Promise<void> {
  try {
    const now = new Date();
    await fs.utimes(file, now, now).catch(async () => fs.writeFile(file, `${now.toISOString()}\n`));
  } catch {
    /* the probe will say so */
  }
}

/** 0 when the file was touched within `maxAgeSeconds`, else 1. */
export async function aliveExitCode(file: string, maxAgeSeconds: number): Promise<0 | 1> {
  try {
    const st = await fs.stat(file);
    return Date.now() - st.mtimeMs <= maxAgeSeconds * 1000 ? 0 : 1;
  } catch {
    return 1;
  }
}
