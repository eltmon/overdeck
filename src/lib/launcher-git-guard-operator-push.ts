/**
 * PAN-7128 WI-18: the agent shims refuse `git push` and `gh pr create` in a
 * repository whose project sets `push_policy: operator`.
 *
 * The launcher resolves each operator repository root (`resolveOperatorPushRepos`,
 * polyrepo members included) to its canonical common git dir once, into
 * `_OVERDECK_PUSH_OFF` (`:a:b:`, empty, or `all` when projects.yaml could not
 * be read), the way the commit-trailer opt-out does (PAN-6715). The `git` shim
 * refuses a push whose target repository (`-C` and `--git-dir` resolved by
 * `_overdeck_common_dir`) is one of them, so a member worktree, another
 * checkout and `git -C` are all covered. The `gh` shim refuses `gh pr create`
 * run from one of them. Agent shims only: an operator's conversation is not
 * limited. `OVERDECK_PAN_GIT_OP=1` still bypasses the git shim, but no
 * Overdeck push door runs for an operator-push issue (WI-16).
 *
 * Plain POSIX sh; every `$` in the shim lines is a runtime expansion, escaped
 * for the launcher's unquoted heredoc.
 */
import { shellQuote } from './shell-quote.js';
import type { OperatorPushRepos } from './projects/push-policy.js';

const REFUSAL = 'push_policy is operator for this repository: only the operator pushes its branch or opens its pull request. Commit locally, close items with pan task done, and finish with pan done <issue>.';

const escape = (lines: readonly string[]): string[] => lines.map((line) => line.replace(/\$/g, '\\$'));

/** Launcher lines that set `_OVERDECK_PUSH_OFF`. Needs `_OVERDECK_REAL_GIT`; never fails a `set -e` launcher. */
export function operatorPushLauncherLines(repos: OperatorPushRepos): string[] {
  if (repos === 'all') return ['_OVERDECK_PUSH_OFF=all'];
  if (repos.length === 0) return ['_OVERDECK_PUSH_OFF=""'];
  return [
    '_OVERDECK_PUSH_OFF=""',
    `for _overdeck_push_path in ${repos.map(shellQuote).join(' ')}; do`,
    '  _overdeck_push_dir="$(cd "$_overdeck_push_path" 2>/dev/null && _overdeck_c="$("$_OVERDECK_REAL_GIT" rev-parse --git-common-dir 2>/dev/null)" && [ -n "$_overdeck_c" ] && cd "$_overdeck_c" 2>/dev/null && pwd -P)" || _overdeck_push_dir=""',
    '  if [ -n "$_overdeck_push_dir" ]; then _OVERDECK_PUSH_OFF="${_OVERDECK_PUSH_OFF:-:}$_overdeck_push_dir:"; fi',
    'done',
  ];
}

/** `git` shim lines, after `_overdeck_git_command` and `_overdeck_common_dir` exist: refuse a push into an operator repository. */
export function operatorPushShimLines(): string[] {
  return [
    '_OVERDECK_PUSH_OFF="$_OVERDECK_PUSH_OFF"',
    ...escape([
      'if [ "$_overdeck_git_command" = push ] && [ -n "$_OVERDECK_PUSH_OFF" ]; then',
      '  _op_push_common="$(_overdeck_common_dir "$@")"',
      '  case "$_OVERDECK_PUSH_OFF" in',
      `    all|*":$_op_push_common:"*) echo "Overdeck refused git push: ${REFUSAL}" >&2; exit 1 ;;`,
      '  esac',
      'fi',
    ]),
  ];
}

/** `gh` shim lines, after `_overdeck_gh_cmd`/`_overdeck_gh_sub` exist: refuse `gh pr create` from an operator repository. */
export function operatorPrShimLines(): string[] {
  return [
    '_OVERDECK_REAL_GIT="$_OVERDECK_REAL_GIT"',
    '_OVERDECK_PUSH_OFF="$_OVERDECK_PUSH_OFF"',
    ...escape([
      'if [ "$_overdeck_gh_cmd:$_overdeck_gh_sub" = "pr:create" ] && [ -n "$_OVERDECK_PUSH_OFF" ]; then',
      '  _op_pr_common="$(_op_c="$("$_OVERDECK_REAL_GIT" rev-parse --git-common-dir 2>/dev/null)" && [ -n "$_op_c" ] && cd "$_op_c" 2>/dev/null && pwd -P)"',
      '  case "$_OVERDECK_PUSH_OFF" in',
      `    all|*":$_op_pr_common:"*) echo "Overdeck refused gh pr create: ${REFUSAL}" >&2; exit 1 ;;`,
      '  esac',
      'fi',
    ]),
  ];
}
