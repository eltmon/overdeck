/**
 * PAN-8020: the `gh` shims of agents and conversations refuse `gh issue` without a repository in a checkout whose
 * tickets are kept in `issues_repo`. `gh` would take the repository of the folder, which is the code repository, and
 * `gh issue close 12` would close an unrelated issue there.
 *
 * Like `launcher-git-guard-operator-push.ts`: the launcher resolves the checkouts of split projects (polyrepo members
 * included) to their canonical common git dirs once, and the shim compares the folder it runs in, so every worktree is
 * covered. Without a split project no line is written.
 *
 * Plain POSIX sh; every `$` in the shim lines is a runtime expansion, escaped for the launcher's unquoted heredoc.
 */
import { isAbsolute, join } from 'node:path';

import { codeRepositoryOf, isSplitProject, ticketsRepositoryOf } from './projects/issues-repo.js';
import { canonicalPath } from './projects/path-containment.js';
import { loadProjectsConfigSync, type ProjectsConfig } from './projects.js';
import { shellQuote } from './shell-quote.js';

export interface SplitCheckout { path: string; refusal: string }

/** The checkouts of split projects, and what the shim says there. Empty when projects.yaml cannot be read. */
export function resolveSplitCheckouts(load: () => ProjectsConfig = loadProjectsConfigSync): SplitCheckout[] {
  let projects: ProjectsConfig['projects'];
  try {
    projects = load().projects ?? {};
  } catch (error) {
    console.warn(`PAN-8020: failed to load projects.yaml, so gh issue is not checked for its repository: ${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
  return Object.entries(projects).flatMap(([key, project]) => {
    if (!project.path || !isSplitProject(project)) return [];
    const [tickets, code] = [ticketsRepositoryOf(project), codeRepositoryOf(project)].map((one) => one && `${one.owner}/${one.repo}`);
    const other = code ? `, or --repo ${code} for the code repository's own issues` : '';
    const refusal = tickets
      ? `This checkout's tickets are in ${tickets}: add --repo ${tickets}${other}.`
      : `This checkout's tickets are not in its own repository, and issues_repo of ${key} in projects.yaml is not owner/repo. Correct it${other}.`;
    const root = canonicalPath(project.path);
    const members = (project.workspace?.repos ?? []).flatMap(({ path }) => (path ? [canonicalPath(isAbsolute(path) ? path : join(root, path))] : []));
    return [...new Set([root, ...members])].map((path) => ({ path, refusal }));
  });
}

/** Launcher lines that set `_OVERDECK_SPLIT_<n>` to each checkout's common git dir. Needs `_OVERDECK_REAL_GIT`; never fails a `set -e` launcher. */
export function issuesRepoLauncherLines(checkouts: readonly SplitCheckout[]): string[] {
  return checkouts.map(({ path }, index) =>
    `_OVERDECK_SPLIT_${index}="$(cd ${shellQuote(path)} 2>/dev/null && _overdeck_c="$("$_OVERDECK_REAL_GIT" rev-parse --git-common-dir 2>/dev/null)" && [ -n "$_overdeck_c" ] && cd "$_overdeck_c" 2>/dev/null && pwd -P)" || _OVERDECK_SPLIT_${index}=""`);
}

const escape = (line: string): string => line.replace(/[\\$`]/g, '\\$&');

/** `gh` shim lines, after `_overdeck_gh_cmd` exists. */
export function issuesRepoShimLines(checkouts: readonly SplitCheckout[]): string[] {
  if (checkouts.length === 0) return [];
  return [
    '_OVERDECK_REAL_GIT="$_OVERDECK_REAL_GIT"',
    ...[
      'if [ "$_overdeck_gh_cmd" = issue ]; then',
      '  _osp_named=0',
      '  for _osp_arg in "$@"; do',
      '    case "$_osp_arg" in --repo|--repo=*|-R*|--help|-h) _osp_named=1 ;; esac',
      '  done',
      '  if [ "$_osp_named" = 0 ]; then',
      '    _osp_common="$(_osp_c="$("$_OVERDECK_REAL_GIT" rev-parse --git-common-dir 2>/dev/null)" && [ -n "$_osp_c" ] && cd "$_osp_c" 2>/dev/null && pwd -P)"',
    ].map(escape),
    ...checkouts.map(({ refusal }, index) =>
      `    if [ -n "\\$_osp_common" ] && [ "\\$_osp_common" = "$_OVERDECK_SPLIT_${index}" ]; then echo ${escape(shellQuote(refusal))} >&2; exit 1; fi`),
    '  fi',
    'fi',
  ];
}
