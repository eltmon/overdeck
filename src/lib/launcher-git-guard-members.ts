/**
 * PAN-6944: the multi-root part of the agent `git` shim (`launcher-git-guard.ts`) for an issue that
 * spans registered projects. The agent edits several worktrees (the home and one per member), so the
 * single `_OVERDECK_GUARD_ROOT` scope no longer says which repository a git call is guarding.
 *
 * The launcher bakes one guarded root per member, home first: its canonical worktree, its canonical
 * common git dir and the issue branch it must be on. At call time `_overdeck_select_root` reads the
 * target's canonical toplevel and common git dir (after `-C`, `--git-dir` and `--work-tree`) and
 * names one match:
 *
 *   - `assigned`: the toplevel is a guarded worktree of that root's repository. The shim sets
 *     `_OVERDECK_GUARD_ROOT` and `_OVERDECK_GUARD_COMMON` to that root and refuses commit, push,
 *     merge and cherry-pick off its expected branch or on a detached HEAD
 *     (`_overdeck_check_expected_branch`); the existing branch, destructive and push checks follow.
 *   - `nested`: a `.swarm/<item>` worktree inside a guarded worktree of the same repository. It
 *     keeps the existing name-derived branch check (`<branch>-<item>`).
 *   - `other_checkout`: another checkout of a guarded repository (the registered primary clone, a
 *     sibling worktree, the git dir itself). Commit, push, merge and cherry-pick are refused.
 *   - `unresolved`: the target lies under a guarded worktree or common dir but its identity does not
 *     match that root (a nested repository, a replaced worktree). Refused like `other_checkout`.
 *   - `unrelated`: everything else, which passes through untouched.
 *
 * Read-only mode refuses every non-read in every match except `unrelated`. An issue without members
 * passes no roots and gets the legacy single-root shim, byte for byte. Like the rest of the shim this
 * is cheap-path prevention, not a sandbox: an absolute `/usr/bin/git` bypasses it.
 */
import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { promisify } from 'node:util';

import { registeredCheckout, resolveTrustedWorkspaceRepoRoots } from './git/trusted-git-env.js';
import { resolveProjectReposForIssue } from './project-repos.js';
import { hasRegisteredMembers } from './workspace-manager/issue-members.js';

const execFileAsync = promisify(execFile);

/** One worktree the agent may write: canonical paths and the branch it must be on. */
export interface GuardedRoot {
  /** Canonical path of the worktree. */
  worktree: string;
  /** Canonical common git dir of its repository. */
  commonDir: string;
  /** The issue branch the worktree must be on, e.g. `feature/pan-1`. */
  branch: string;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Quote a value for a shim written through the launcher's unquoted heredoc. */
function heredocShellQuote(value: string): string {
  return shellQuote(value).replace(/[\\$`]/g, '\\$&');
}

/** Escape every runtime `$` for the launcher's unquoted heredoc. */
function escapeRuntime(lines: readonly string[]): string[] {
  return lines.map((line) => line.replace(/\$/g, '\\$'));
}

/** `_overdeck_select_root <target> <common>`: sets `_overdeck_match` and, for a guarded match, the root's variables. */
function selectRootLines(roots: readonly GuardedRoot[]): string[] {
  const commonMatches = roots.flatMap((root) => {
    const w = heredocShellQuote(root.worktree);
    const c = heredocShellQuote(root.commonDir);
    const b = heredocShellQuote(root.branch);
    return [
      `  if [ "\\$_osr_common" = ${c} ]; then`,
      `    _OVERDECK_GUARD_ROOT=${w}; _OVERDECK_GUARD_COMMON=${c}; _overdeck_expected_branch=${b}`,
      `    if [ "\\$_osr_top" = ${w} ]; then _overdeck_match=assigned; return 0; fi`,
      '    case "\\$_osr_top" in',
      `      ${w}/.swarm/?*) case "\\$_osr_top" in ${w}/.swarm/*/*) ;; *) _overdeck_match=nested; return 0 ;; esac ;;`,
      '    esac',
      '    _overdeck_match=other_checkout',
      '    return 0',
      '  fi',
    ];
  });
  const pathPatterns = roots
    .flatMap((root) => [root.worktree, root.commonDir])
    .map(heredocShellQuote)
    .flatMap((p) => [p, `${p}/*`])
    .join('|');
  return [
    '_overdeck_select_root() {',
    '  _osr_target="\\$1"',
    '  _osr_common="\\$2"',
    '  _osr_top=""',
    '  _overdeck_match=unrelated',
    '  if [ -n "\\$_osr_common" ]; then',
    '    _osr_top="\\$("\\$_OVERDECK_REAL_GIT" -C "\\$_osr_target" rev-parse --show-toplevel 2>/dev/null)" || _osr_top=""',
    '    [ -z "\\$_osr_top" ] || _osr_top="\\$(cd "\\$_osr_top" 2>/dev/null && pwd -P)" || _osr_top=""',
    '  fi',
    ...commonMatches,
    '  case "\\$_osr_target" in',
    `    ${pathPatterns}) _overdeck_match=unresolved ;;`,
    '  esac',
    '  return 0',
    '}',
  ];
}

/** Runtime shell for the branch check and the refusal; every `$` is escaped by `escapeRuntime`. */
const CHECK_SH = [
  '_overdeck_check_expected_branch() {',
  '  case "$_overdeck_git_command" in commit|push|merge|cherry-pick) ;; *) return 0 ;; esac',
  '  _ocb_branch="$("$_OVERDECK_REAL_GIT" -C "$_overdeck_git_target" branch --show-current 2>/dev/null)"',
  '  [ "$_ocb_branch" = "$_overdeck_expected_branch" ] && return 0',
  '  _ocb_actual="branch $_ocb_branch"',
  '  [ -n "$_ocb_branch" ] || _ocb_actual="a detached HEAD"',
  '  echo "Overdeck refused git $_overdeck_git_command: $_OVERDECK_GUARD_ROOT must be on branch $_overdeck_expected_branch, but it is on $_ocb_actual. Stop and report this via pan tell; do not commit or push from this worktree." >&2',
  '  exit 1',
  '}',
  '_overdeck_refuse_mutation() {',
  '  if [ "$_overdeck_match" = other_checkout ]; then',
  '    echo "Overdeck refused git $_overdeck_git_command: $_overdeck_git_target is another checkout of a repository this issue works in. Commit and push only from the issue\'s own worktree of it ($_OVERDECK_GUARD_ROOT)." >&2',
  '  else',
  '    echo "Overdeck refused git $_overdeck_git_command: $_overdeck_git_target lies inside a worktree or git dir this issue works in, but is not that repository. Stop and report this via pan tell." >&2',
  '  fi',
  '  exit 1',
  '}',
];

/**
 * Default mode: replaces the single-root target scope. Computes the target, selects the root, then
 * either passes an unrelated repository through, refuses a mutation of another checkout, or falls
 * into the existing branch, push and destructive-command checks with the matched root.
 */
export function memberGuardDispatchLines(roots: readonly GuardedRoot[]): string[] {
  return [
    ...selectRootLines(roots),
    ...escapeRuntime(CHECK_SH),
    '_overdeck_git_target="\\$(_overdeck_git_target_dir "\\$@")"',
    '_overdeck_select_root "\\$_overdeck_git_target" "\\$(_overdeck_common_dir "\\$@")"',
    'case "\\$_overdeck_match" in',
    '  assigned) _overdeck_check_expected_branch ;;',
    '  nested) ;;',
    '  other_checkout|unresolved)',
    '    case "\\$_overdeck_git_command" in commit|push|merge|cherry-pick) _overdeck_refuse_mutation ;; esac',
    '    ;;',
    '  *) exec "\\$_OVERDECK_REAL_GIT" "\\$@" ;;',
    'esac',
  ];
}

/** Read-only mode: after the read allowlist, refuse every write that targets any guarded repository or path. */
export function memberGuardReadOnlyScopeLines(roots: readonly GuardedRoot[]): string[] {
  return [
    ...selectRootLines(roots),
    '_overdeck_select_root "\\$(_overdeck_git_target_dir "\\$@")" "\\$(_overdeck_common_dir "\\$@")"',
    '[ "\\$_overdeck_match" != unrelated ] || exec "\\$_OVERDECK_REAL_GIT" "\\$@"',
  ];
}

/**
 * The guarded roots of `issueId`'s launch from `workspacePath` (its home workspace, not a `.swarm`
 * item directory), home first, or undefined for an issue without registered members. Every root
 * must be a worktree of its member's registered checkout; a missing or foreign worktree throws, so
 * the launch fails closed. The common dir is read from the registered checkout, as `trustedGitEnv`
 * does: the trusted environment points git at a shared copy of it instead.
 */
export async function issueGuardedRoots(issueId: string, workspacePath: string): Promise<GuardedRoot[] | undefined> {
  if (!hasRegisteredMembers(issueId)) return undefined;
  const roots = await resolveTrustedWorkspaceRepoRoots(issueId, workspacePath);
  const repos = resolveProjectReposForIssue(issueId) ?? [];
  return Promise.all(roots.map(async (root) => {
    const checkout = registeredCheckout(repos, root.repoKey).repoPath;
    const { stdout } = await execFileAsync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: checkout, encoding: 'utf8' });
    return {
      worktree: await realpath(root.dir),
      commonDir: await realpath(resolve(checkout, stdout.trim())),
      branch: root.sourceBranch,
    };
  }));
}
