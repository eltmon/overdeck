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
 * PAN-6747: git also enters a repository nested in the workspace (a gitlink), whose config the agent
 * writes. `SUBMODULE_GUARD_ENTRIES` keep `git status`, `git diff` and `git fetch` out of it. The
 * value is `dirty`, not `all`: `all` would also hide a committed pointer change from every diff and
 * log. An `ignore` setting in `.gitmodules` outranks the entry and `git add -A` does not read it, so
 * `trustedGitEnv` also refuses such a repository (`git/nested-repositories.ts`).
 *
 * Terminal panes must keep the repository's hooks (an agent's own commits run them in its
 * sandbox), so `withoutGitRepoExecGuard` removes exactly the entries the guard added;
 * `buildChildEnv` calls it for every pane environment.
 */
type GitConfigEntries = ReadonlyArray<readonly [key: string, value: string]>;

export const SUBMODULE_GUARD_ENTRIES: GitConfigEntries = [
  ['diff.ignoreSubmodules', 'dirty'],
  ['submodule.recurse', 'false'],
];

export const GIT_REPO_EXEC_GUARD_ENTRIES: GitConfigEntries = [
  ['core.hooksPath', '/dev/null'],
  ['core.fsmonitor', 'false'],
  ...SUBMODULE_GUARD_ENTRIES,
];

/** Set while the guard is applied: the `GIT_CONFIG_COUNT` the environment had before it. */
export const GIT_REPO_EXEC_GUARD_MARKER = 'OVERDECK_GIT_EXEC_GUARD_BASE';

function baseCount(env: NodeJS.ProcessEnv): number {
  const count = Number(env.GIT_CONFIG_COUNT ?? '0');
  return Number.isInteger(count) && count > 0 ? count : 0;
}

/** Write `entries` to `env` in place, after its first `base` config entries. */
function setEntries(env: NodeJS.ProcessEnv, base: number, entries: GitConfigEntries): void {
  entries.forEach(([key, value], offset) => {
    env[`GIT_CONFIG_KEY_${base + offset}`] = key;
    env[`GIT_CONFIG_VALUE_${base + offset}`] = value;
  });
  env.GIT_CONFIG_COUNT = String(base + entries.length);
}

/** A copy of `env` with `SUBMODULE_GUARD_ENTRIES` added, for a process the whole guard is not applied to. */
export function withSubmoduleGuard(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const guarded = { ...env };
  setEntries(guarded, baseCount(env), SUBMODULE_GUARD_ENTRIES);
  return guarded;
}

/**
 * Add the guard's entries to `env` in place (once). An environment inherited from an older Overdeck
 * (a restart started by the running dashboard) can hold the marker with fewer entries; they are completed.
 */
export function applyGitRepoExecGuard(env: NodeJS.ProcessEnv = process.env): void {
  const marker = env[GIT_REPO_EXEC_GUARD_MARKER];
  const base = marker === undefined ? baseCount(env) : Number(marker);
  if (marker !== undefined && baseCount(env) >= base + GIT_REPO_EXEC_GUARD_ENTRIES.length) return;
  setEntries(env, base, GIT_REPO_EXEC_GUARD_ENTRIES);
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
