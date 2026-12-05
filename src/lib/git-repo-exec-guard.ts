/**
 * PAN-5754: git that Overdeck runs outside a sandbox never runs code the repository supplies.
 *
 * The dashboard runs git in agent workspaces (status reads, forwarded verbs, `pan done`, review,
 * merge and verification paths). A workspace is writable by its agent, and a repository can name
 * commands git runs: hooks (`core.hooksPath` may be relative to the worktree) and an fsmonitor
 * command. `applyGitRepoExecGuard` adds config entries through `GIT_CONFIG_COUNT`, which outrank
 * every config file: `core.hooksPath=/dev/null` and `core.fsmonitor=false`. The dashboard applies
 * it to its own environment at boot, so every git child it starts inherits it.
 *
 * Terminal panes must keep the repository's hooks (an agent's own commits run them in its
 * sandbox), so `withoutGitRepoExecGuard` removes exactly the entries the guard added;
 * `buildChildEnv` calls it for every pane environment.
 */
export const GIT_REPO_EXEC_GUARD_ENTRIES: ReadonlyArray<readonly [key: string, value: string]> = [
  ['core.hooksPath', '/dev/null'],
  ['core.fsmonitor', 'false'],
];

/** Set while the guard is applied: the `GIT_CONFIG_COUNT` the environment had before it. */
export const GIT_REPO_EXEC_GUARD_MARKER = 'OVERDECK_GIT_EXEC_GUARD_BASE';

function baseCount(env: NodeJS.ProcessEnv): number {
  const count = Number(env.GIT_CONFIG_COUNT ?? '0');
  return Number.isInteger(count) && count > 0 ? count : 0;
}

/** Add the guard's entries to `env` in place (once). */
export function applyGitRepoExecGuard(env: NodeJS.ProcessEnv = process.env): void {
  if (env[GIT_REPO_EXEC_GUARD_MARKER] !== undefined) return;
  const base = baseCount(env);
  GIT_REPO_EXEC_GUARD_ENTRIES.forEach(([key, value], offset) => {
    env[`GIT_CONFIG_KEY_${base + offset}`] = key;
    env[`GIT_CONFIG_VALUE_${base + offset}`] = value;
  });
  env.GIT_CONFIG_COUNT = String(base + GIT_REPO_EXEC_GUARD_ENTRIES.length);
  env[GIT_REPO_EXEC_GUARD_MARKER] = String(base);
}

/** Remove the guard's entries from `env` in place, restoring the count it had before. */
export function withoutGitRepoExecGuard<T extends Record<string, string | undefined>>(env: T): T {
  const marker = env[GIT_REPO_EXEC_GUARD_MARKER];
  if (marker === undefined) return env;
  const base = Number(marker);
  const record = env as Record<string, string | undefined>;
  GIT_REPO_EXEC_GUARD_ENTRIES.forEach((_, offset) => {
    delete record[`GIT_CONFIG_KEY_${base + offset}`];
    delete record[`GIT_CONFIG_VALUE_${base + offset}`];
  });
  if (base > 0) record.GIT_CONFIG_COUNT = String(base);
  else delete record.GIT_CONFIG_COUNT;
  delete record[GIT_REPO_EXEC_GUARD_MARKER];
  return env;
}
