#!/usr/bin/env node
/**
 * guard-git-config-writes.mjs — PAN-6734: host git never replaces a project repository's config.
 *
 * Git writes `config`/`config.worktree` by renaming a lock file over them, and a rename over a
 * file a running agent sandbox mounts read-only detaches that mount, so the agent can then write
 * the config every later host git reads. So in src/ these forms are refused outside the in-place
 * writer (src/lib/git/config-in-place.ts) and the branch deleter (src/lib/git/branch-delete.ts):
 *
 * - `git config` with a value, or `--unset`/`--add`/`--replace-all`/`--remove-section`
 *   (reads with `--get*`, `--list` or `--show-*` pass) -> editGitConfig
 * - `git branch -d/-D/-m/-M/-u/--set-upstream-to` -> deleteLocalBranch / editGitConfig
 * - `git push -u` / `--set-upstream` -> push without it; set the upstream through editGitConfig
 * - `git remote add|set-url|remove|rename` -> editGitConfig
 * - `git worktree add` without `--no-track` or `--detach`
 * - `git checkout -b|-B` / `git switch -c|-C` without `--no-track`
 *
 * A line that is not git on a project repository (a private clone, another program's `config`
 * verb, message text) carries `git-config-write-ok: <reason>` on that line or the line above.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const EXEMPT_FILES = new Set(['src/lib/git/config-in-place.ts', 'src/lib/git/branch-delete.ts']);
const MARKER = 'git-config-write-ok:';

/** A quoted argv element: `'x'`, `"x"` or `` `x` ``. */
const q = (word) => `['"\`]${word}['"\`]`;
const argv = (...words) => new RegExp(words.map(q).join('\\s*,\\s*'));
const shell = (pattern) => new RegExp(`\\bgit\\s+(?:-C\\s+\\S+\\s+)?${pattern}`);

const READ_CONFIG = /--get\b|--get-all|--get-regexp|--get-urlmatch|--list\b|['"`]-l['"`]|--show-origin|--show-scope|--name-only/;

/** [name, test(line) -> boolean] */
const RULES = [
  // `['config', …]`, `['-C', dir, 'config', …]` or a `git config …` string.
  ['git config write', (line) =>
    (new RegExp(`(?:\\[|${q('-C')}\\s*,\\s*[^,]+,)\\s*${q('config')}\\s*,`).test(line) || shell('config\\b').test(line))
    && !READ_CONFIG.test(line)],
  ['git branch -d/-D/-m/-M/-u', (line) =>
    argv('branch', '-(?:d|D|m|M|u|-delete|-move|-set-upstream-to)').test(line)
    || shell('branch\\s+(?:-[dDmMu]\\b|--delete\\b|--move\\b|--set-upstream-to\\b)').test(line)],
  ['git push -u/--set-upstream', (line) =>
    (new RegExp(q('push')).test(line) || shell('push\\b').test(line)) && /['"`\s]-u['"`\s]|--set-upstream\b/.test(line)],
  ['git remote add/set-url/remove/rename', (line) =>
    argv('remote', '(?:add|set-url|remove|rm|rename)').test(line)
    || shell('remote\\s+(?:add|set-url|remove|rm|rename)\\b').test(line)],
  ['git worktree add without --no-track/--detach', (line) =>
    (argv('worktree', 'add').test(line) || shell('worktree\\s+add\\b').test(line)) && !/--no-track|--detach/.test(line)],
  ['git checkout -b / switch -c without --no-track', (line) =>
    (argv('checkout', '-[bB]').test(line) || argv('switch', '-[cC]').test(line)
      || shell('(?:checkout\\s+-[bB]|switch\\s+-[cC])\\b').test(line)) && !/--no-track/.test(line)],
];

function* sourceFiles(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === 'node_modules' || entry.name === 'frontend') continue;
      yield* sourceFiles(path);
    } else if (/\.(?:ts|tsx|js|mjs)$/.test(entry.name) && !/\.test\.[a-z]+$/.test(entry.name)) {
      yield path;
    }
  }
}

const violations = [];
for (const path of sourceFiles(join(root, 'src'))) {
  const file = relative(root, path);
  if (EXEMPT_FILES.has(file)) continue;
  const lines = readFileSync(path, 'utf8').split('\n');
  lines.forEach((line, index) => {
    if (/^\s*(?:\*|\/\/|\/\*)/.test(line)) return; // comments
    const rule = RULES.find(([, test]) => test(line));
    if (!rule) return;
    if (line.includes(MARKER) || (lines[index - 1] ?? '').includes(MARKER)) return;
    violations.push(`${file}:${index + 1}: ${rule[0]}: ${line.trim()}`);
  });
}

if (violations.length > 0) {
  console.error('✗ host git that replaces a repository config file (PAN-6734):');
  for (const violation of violations) console.error(`  ${violation}`);
  console.error('Write config through editGitConfig (src/lib/git/config-in-place.ts), delete branches through');
  console.error('deleteLocalBranch (src/lib/git/branch-delete.ts), pass --no-track, and push without -u.');
  console.error(`A line that is not git on a project repository carries "${MARKER} <reason>" on it or the line above.`);
  process.exit(1);
}
console.log('✓ git-config-writes guard passed (no host git replaces a repository config file)');
