// A path setting that is set to an empty text is a stack's mistake (a compose file that passes an unset variable). `??` takes "" as a value, so the worker would use "" as a state folder and install the
// `tonoman` command at "/_cli". An empty (or blank) value is treated as NOT SET, once, at the start of the worker.

/** The settings that name a folder of the worker. */
export const PATH_SETTINGS = ["TONOMAN_STATE_ROOT", "TONOMAN_STATE_ROOT_WORKER", "TONOMAN_IDENTITY_DIR", "TONOMAN_SECRETS_DIR", "CLAUDE_CONFIG_ROOT", "CODEX_HOME", "TONOMAN_WORKDIR"] as const;

/** Removes each blank path setting from `env`, and returns the names it removed (the caller says them once). */
export function unsetBlankPaths(env: NodeJS.ProcessEnv, names: readonly string[] = PATH_SETTINGS): string[] {
  const removed: string[] = [];
  for (const n of names) {
    if (env[n] !== undefined && env[n]!.trim() === "") {
      delete env[n];
      removed.push(n);
    }
  }
  return removed;
}
