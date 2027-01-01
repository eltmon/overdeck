/**
 * Per-agent `git` shim installed on the agent's PATH by its launcher.
 *
 * The shim blocks the three history-moving commands agents must never run
 * against their own worktree (`rebase`, state-moving `stash`, `reset --hard`)
 * and passes everything else through to the real git.
 *
 * Two scoping rules keep the guard honest (PAN-3189):
 *
 *   1. It only fires when the git invocation targets the agent's own worktree
 *      (`guardRoot`). A `git rebase` inside a test fixture's temp repo is not
 *      the behavior this guard exists to prevent, and blocking it made the
 *      workspace test suite untrustworthy — which pushed agents onto weaker
 *      gates, or onto stripping the guard entirely.
 *   2. The launcher drops any *other* agent's guard directory from PATH before
 *      prepending its own, so a Flywheel-spawned agent never runs behind the
 *      orchestrator's shim inherited through the environment.
 *
 * `read-only` mode (PAN-3920 workers, `pan worker run --read-only`) is scoped
 * to the guarded workspace's *repository*, not its directory: a git call that
 * resolves (through the cwd, `-C`, `--git-dir`/`GIT_DIR` and `--work-tree`) to
 * the same `git rev-parse --git-common-dir` is refused unless it is a read.
 * That covers the primary checkout, every other worktree, and subdirectories.
 * It is a PATH shim that prevents accidental git writes, not a sandbox: an
 * absolute `/usr/bin/git` bypasses it, so does `OVERDECK_PAN_GIT_OP=1` (the
 * switch `pan`'s own git operations use), and file-system and network writes are
 * not restricted at all.
 *
 * The same guard directory also holds a `gh` shim (PAN-4264) that records each
 * agent `gh` call in the GitHub quota ledger and, first, refuses writes of the
 * operator grant labels `released`, `auto-merge`, `hold-for-uat` and `vetoed`
 * (PAN-4343, PAN-5325). An absolute `/usr/bin/gh` bypasses it too. In agent
 * panes and conversations alike it also refuses `gh` watch modes and the same
 * read within 30 s (PAN-6698, `launcher-gh-shim-limits.ts`).
 *
 * Default mode also refuses `commit`, `push`, `merge` and `cherry-pick` in a
 * drifted worktree (PAN-4337): when the target's toplevel is a linked worktree
 * named `feature-<name>` it must be on `feature/<name>`; `feature-<name>-strike`
 * must be on `strike/<name>`; `feature-<name>-slot-<n>` must be on
 * `feature/<name>-slot-<n>` or that plus `-attempt-<digits>` (a blocked-slot
 * retry); and `<that>/.swarm/<item>` must be on `<base>-<item>`. The
 * expectation is derived from git at call time, never stamped, so an
 * in-harness subagent committing in an item worktree is checked against that
 * item's branch. Detached HEAD is refused too. Like the rest of default mode
 * this is cheap-path prevention: `--git-dir`, `GIT_DIR` and `--work-tree` are
 * not followed.
 *
 * PAN-5281: for `git commit`, the agent shim adds the trailer
 * `Overdeck-Agent: <agentId>` (the id is written into the shim at launch) and
 * passes `-c trailer.Overdeck-Agent.ifexists=addIfDifferent` so an amend never
 * duplicates it, plus `-c trailer.Overdeck-Agent.ifmissing=add` so a repository
 * `trailer.ifmissing=doNothing` cannot drop it. Conversations get a trailer-only `git` shim beside their `gh`
 * shim that adds `Overdeck-Conversation: <id>` and refuses nothing. The bypass
 * skips the trailer; an absolute `/usr/bin/git` is not attributed; git older
 * than 2.32 (no `commit --trailer`) gets no trailer. PAN-6715: a project with
 * `commit_trailers: false` in projects.yaml opts its repositories out: the launcher bakes
 * their common git dirs into both shims, and a commit whose target resolves to one of them
 * gets no trailer.
 * `src/lib/git/attributed-commits.ts` reads the trailers back.
 *
 * PAN-5698: default mode also refuses destructive pushes (force, remote
 * deletes, the default branch) and, in every role except `ship`, `gh pr
 * merge`, `gh release`, `gh repo delete` and `gh api` DELETE. The push guard
 * also covers a push from another checkout of the guarded repository. See
 * `launcher-git-guard-destructive.ts` for the exact rules.
 */
import { join } from 'node:path';
import { getOverdeckHome } from './paths.js';
import { agentLedgerDir, type AgentLedgerOwner } from './github-quota/agent-ledger.js';
import { getGitHubQuotaDir } from './github-quota/ledger.js';
import type { Role } from './agents/role.js';
import { ghAliasDenyShimLines, ghApiMethodShimLines, ghDestructiveDenyShimLines, pushGuardShimLines } from './launcher-git-guard-destructive.js';
import { ghLocalDoorLauncherLines, ghLocalDoorShimLines, gitPushMarkShimLines } from './launcher-gh-local-door.js';
import { ghReviewReadsShimLines } from './launcher-gh-review-reads.js';
import { ghLedgerFieldsShimLines, ghRepeatLimitShimLines, ghSubcommandShimLines, ghWatchDenyShimLines } from './launcher-gh-shim-limits.js';
import { memberGuardDispatchLines, memberGuardReadOnlyScopeLines, type GuardedRoot } from './launcher-git-guard-members.js';
import { issuesRepoLauncherLines, issuesRepoShimLines, resolveSplitCheckouts } from './launcher-git-guard-issues-repo.js';
import { operatorPrShimLines, operatorPushLauncherLines, operatorPushShimLines } from './launcher-git-guard-operator-push.js';
import { privateTicketGhShimLines, privateTicketShimLines } from './launcher-git-guard-private-tickets.js';
import { resolveOperatorPushRepos } from './projects/push-policy.js';
import { bashPathEntry } from './windows/git-bash.js';

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export type GitGuardMode = 'default' | 'read-only';

/** PAN-6715: the baked commit-trailer opt-out a launcher passes to a shim; `'all'` disables every repository's trailer. */
export type TrailerOptOut = readonly string[] | 'all';

/**
 * The read-only shim's decision logic, as plain POSIX sh. Every `$` is a
 * runtime expansion inside the shim, so `readOnlyShimLines` escapes them for
 * the unquoted heredoc the launcher writes the shim with.
 *
 * `_overdeck_ro_allowed` answers "is this invocation a read?":
 *   - always-read subcommands (status, diff, log, show, rev-parse, ...);
 *   - `config` only when its FIRST argument is --get, --get-all,
 *     --get-regexp, --list/-l (or the `get`/`list` subcommands), followed
 *     only by read options from an exact list;
 *   - `remote` only bare, `-v`, `show [-n]` or `get-url [--push|--all]`;
 *   - `branch` only `--show-current`, `--list`/`-l` with patterns, a bare
 *     listing, and the exact listing options (-a, -r, -v, -vv, --contains,
 *     --merged, --no-merged, --points-at, --sort=, --format=);
 *   - never `fetch`: it writes refs.
 *
 * The repository scope comes from `_overdeck_common_dir` (`COMMON_DIR_SH`).
 */
const READ_ONLY_SHIM_SH = [
  '_overdeck_ro_allowed() {',
  '  while [ "$#" -gt 0 ]; do',
  '    case "$1" in',
  '      -C|-c|--git-dir|--work-tree|--namespace|--config-env|--super-prefix|--attr-source)',
  '        shift',
  '        [ "$#" -gt 0 ] && shift',
  '        ;;',
  '      --) shift; break ;;',
  '      -*) shift ;;',
  '      *) break ;;',
  '    esac',
  '  done',
  '  _ro_cmd="${1:-}"',
  '  [ "$#" -gt 0 ] && shift',
  '  case "$_ro_cmd" in',
  '    ""|status|diff|log|show|rev-parse|rev-list|ls-files|ls-tree|blame|cat-file|merge-base|describe|grep|shortlog|for-each-ref|show-ref|help|version)',
  '      return 0 ;;',
  // Exact-token allowlists only: git accepts unique prefixes of long options
  // and stops option parsing at the first plain argument, so a denylist or an
  // "a read flag appears somewhere" check can always be walked around.
  '    config)',
  '      case "${1:-}" in',
  '        --get|--get-all|--get-regexp|--list|-l|get|list) shift ;;',
  '        *) return 1 ;;',
  '      esac',
  '      for _ro_arg in "$@"; do',
  '        case "$_ro_arg" in',
  '          --local|--global|--system|--worktree|--show-origin|--show-scope|-z|--null|--name-only|--includes|--no-includes|--all|--regexp|--type=*|--default=*|--value=*|--url=*) ;;',
  '          -*) return 1 ;;',
  '        esac',
  '      done',
  '      return 0 ;;',
  '    remote)',
  '      while [ "$#" -gt 0 ]; do',
  '        case "$1" in -v|--verbose) shift ;; *) break ;; esac',
  '      done',
  '      [ "$#" -eq 0 ] && return 0',
  '      _ro_sub="$1"',
  '      shift',
  '      case "$_ro_sub" in',
  '        show) _ro_ok=" -n " ;;',
  '        get-url) _ro_ok=" --push --all " ;;',
  '        *) return 1 ;;',
  '      esac',
  '      for _ro_arg in "$@"; do',
  '        case "$_ro_arg" in',
  '          -*) case "$_ro_ok" in *" $_ro_arg "*) ;; *) return 1 ;; esac ;;',
  '        esac',
  '      done',
  '      return 0 ;;',
  '    branch)',
  '      _ro_list=0',
  '      _ro_value=0',
  '      for _ro_arg in "$@"; do',
  // --contains/--merged/--no-merged/--points-at take the next word as their commit.
  '        if [ "$_ro_value" = 1 ]; then',
  '          _ro_value=0',
  '          case "$_ro_arg" in -*) ;; *) continue ;; esac',
  '        fi',
  '        case "$_ro_arg" in',
  '          --show-current|--list|-l) _ro_list=1 ;;',
  '          -a|-r|-v|-vv|--all|--remotes|--verbose|--sort=*|--format=*) ;;',
  '          --contains|--no-contains|--merged|--no-merged|--points-at) _ro_list=1; _ro_value=1 ;;',
  '          --contains=*|--no-contains=*|--merged=*|--no-merged=*|--points-at=*) _ro_list=1 ;;',
  '          -*) return 1 ;;',
  // A plain word is a pattern in list mode, and a new branch name otherwise.
  '          *) [ "$_ro_list" = 1 ] || return 1 ;;',
  '        esac',
  '      done',
  '      return 0 ;;',
  '  esac',
  '  return 1',
  '}',
  '_overdeck_ro_allowed "$@" && exec "$_OVERDECK_REAL_GIT" "$@"',
  'if [ -n "$_OVERDECK_GUARD_COMMON" ]; then',
  '  _ro_target="$(_overdeck_common_dir "$@")"',
  '  [ "$_ro_target" = "$_OVERDECK_GUARD_COMMON" ] || exec "$_OVERDECK_REAL_GIT" "$@"',
  'else',
  // Not a repository at launch: fall back to the directory scope.
  '  _ro_target="$(_overdeck_git_target_dir "$@")"',
  '  case "$_ro_target" in',
  '    "$_OVERDECK_GUARD_ROOT"|"$_OVERDECK_GUARD_ROOT"/*) ;;',
  '    *) exec "$_OVERDECK_REAL_GIT" "$@" ;;',
  '  esac',
  'fi',
  'echo "This worker is read-only: git $_overdeck_git_command is blocked in its repository (reads such as status, diff, log and show are allowed)." >&2',
  'exit 1',
];

/**
 * `_overdeck_common_dir` prints the canonical common git dir an invocation
 * resolves to (through the cwd, `-C`, `--git-dir` and `--work-tree`), or
 * nothing when it is not inside a repository. Read-only mode scopes every
 * write to the guarded repository with it; default mode scopes `push`
 * (PAN-5698), so another checkout of the same repository is still guarded.
 */
const COMMON_DIR_SH = [
  '_overdeck_common_dir() {',
  '  _ro_dir="$(pwd -P 2>/dev/null || pwd)"',
  '  _ro_gitdir=""',
  '  _ro_worktree=""',
  '  while [ "$#" -gt 0 ]; do',
  '    case "$1" in',
  '      -C)',
  '        shift',
  '        [ "$#" -gt 0 ] || break',
  '        case "$1" in /*) _ro_dir="$1" ;; *) _ro_dir="$_ro_dir/$1" ;; esac',
  '        shift ;;',
  '      -C?*)',
  '        _ro_c="${1#-C}"',
  '        case "$_ro_c" in /*) _ro_dir="$_ro_c" ;; *) _ro_dir="$_ro_dir/$_ro_c" ;; esac',
  '        shift ;;',
  '      --git-dir) shift; [ "$#" -gt 0 ] || break; _ro_gitdir="$1"; shift ;;',
  '      --git-dir=*) _ro_gitdir="${1#--git-dir=}"; shift ;;',
  '      --work-tree) shift; [ "$#" -gt 0 ] || break; _ro_worktree="$1"; shift ;;',
  '      --work-tree=*) _ro_worktree="${1#--work-tree=}"; shift ;;',
  '      -c|--namespace|--config-env|--super-prefix|--attr-source) shift; [ "$#" -gt 0 ] && shift ;;',
  '      --) break ;;',
  '      -*) shift ;;',
  '      *) break ;;',
  '    esac',
  '  done',
  '  (',
  '    cd "$_ro_dir" 2>/dev/null || exit 1',
  '    if [ -n "$_ro_gitdir" ]; then GIT_DIR="$_ro_gitdir"; export GIT_DIR; fi',
  '    if [ -n "$_ro_worktree" ]; then GIT_WORK_TREE="$_ro_worktree"; export GIT_WORK_TREE; fi',
  '    _ro_common="$("$_OVERDECK_REAL_GIT" rev-parse --git-common-dir 2>/dev/null)" || exit 1',
  '    [ -n "$_ro_common" ] || exit 1',
  '    cd "$_ro_common" 2>/dev/null && pwd -P',
  '  )',
  '}',
];

/** `_overdeck_common_dir`, escaped for the launcher's unquoted heredoc. */
function commonDirShimLines(): string[] {
  return COMMON_DIR_SH.map((line) => line.replace(/\$/g, '\\$'));
}

/**
 * The read-only tail of the shim, escaped for the launcher's unquoted heredoc. PAN-6944: with guarded
 * roots the repository scope is every member's (`launcher-git-guard-members.ts`) instead of one.
 */
function readOnlyShimLines(guardedRoots?: readonly GuardedRoot[]): string[] {
  const escaped = READ_ONLY_SHIM_SH.map((line) => line.replace(/\$/g, '\\$'));
  if (!guardedRoots?.length) return escaped;
  const scopeStart = READ_ONLY_SHIM_SH.findIndex((line) => line.startsWith('_overdeck_ro_allowed "$@"')) + 1;
  return [...escaped.slice(0, scopeStart), ...memberGuardReadOnlyScopeLines(guardedRoots), ...escaped.slice(-2)];
}

/**
 * PAN-4337: refuse commit/push/merge/cherry-pick when the target worktree is
 * off its expected branch. The expectation is derived from the target's
 * toplevel at call time: a linked worktree named `feature-<name>` expects
 * `feature/<name>`; `feature-<name>-strike` (`pan strike`, `strike.ts:122`)
 * expects `strike/<name>` instead; `<that>/.swarm/<item>` expects
 * `<base>-<item>`. A `feature-<name>-slot-<n>` workspace also accepts
 * `feature/<name>-slot-<n>-attempt-<digits>` (`archiveBlockedSwarmSlot`,
 * `swarm-blocked-slot.ts:112-115`, reuses the slot directory on a fresh
 * branch after a blocked-slot retry). Anything else (primary checkouts,
 * `git init` wrappers, other worktrees) has no expectation and passes
 * through. Plain POSIX sh; every `$` is a runtime expansion, escaped by
 * `branchCheckShimLines`.
 */
const BRANCH_CHECK_SH = [
  'case "$_overdeck_git_command" in',
  '  commit|push|merge|cherry-pick)',
  '    _overdeck_top="$("$_OVERDECK_REAL_GIT" -C "$_overdeck_git_target" rev-parse --show-toplevel 2>/dev/null)"',
  '    _overdeck_expected=""',
  '    _overdeck_expect_attempt=0',
  '    if [ -n "$_overdeck_top" ] && [ -f "$_overdeck_top/.git" ]; then',
  '      case "$_overdeck_top" in',
  '        */.swarm/*) _overdeck_ws="${_overdeck_top%/.swarm/*}"; _overdeck_item="${_overdeck_top##*/.swarm/}" ;;',
  '        *) _overdeck_ws="$_overdeck_top"; _overdeck_item="" ;;',
  '      esac',
  '      _overdeck_ws_name="${_overdeck_ws##*/}"',
  '      case "$_overdeck_ws_name" in',
  '        feature-*-strike)',
  '          _overdeck_strike_id="${_overdeck_ws_name#feature-}"',
  '          _overdeck_strike_id="${_overdeck_strike_id%-strike}"',
  '          _overdeck_expected="strike/$_overdeck_strike_id"',
  '          ;;',
  '        feature-*-slot-[0-9]*)',
  '          _overdeck_expected="feature/${_overdeck_ws_name#feature-}"',
  '          _overdeck_expect_attempt=1',
  '          ;;',
  '        feature-?*)',
  '          _overdeck_expected="feature/${_overdeck_ws_name#feature-}"',
  '          ;;',
  '      esac',
  '      case "$_overdeck_item" in',
  '        */*) _overdeck_expected=""; _overdeck_expect_attempt=0 ;;',
  '        ?*)',
  '          [ -z "$_overdeck_expected" ] || _overdeck_expected="$_overdeck_expected-$_overdeck_item"',
  '          _overdeck_expect_attempt=0',
  '          ;;',
  '      esac',
  '    fi',
  '    if [ -n "$_overdeck_expected" ]; then',
  '      _overdeck_branch="$("$_OVERDECK_REAL_GIT" -C "$_overdeck_git_target" branch --show-current 2>/dev/null)"',
  '      _overdeck_branch_ok=0',
  '      if [ "$_overdeck_branch" = "$_overdeck_expected" ]; then',
  '        _overdeck_branch_ok=1',
  '      elif [ "$_overdeck_expect_attempt" = 1 ]; then',
  '        case "$_overdeck_branch" in',
  '          "$_overdeck_expected"-attempt-[0-9]*) _overdeck_branch_ok=1 ;;',
  '        esac',
  '      fi',
  '      if [ "$_overdeck_branch_ok" != 1 ]; then',
  '        _overdeck_actual="branch $_overdeck_branch"',
  '        [ -n "$_overdeck_branch" ] || _overdeck_actual="a detached HEAD"',
  '        echo "Overdeck refused git $_overdeck_git_command: $_overdeck_top must be on branch $_overdeck_expected, but it is on $_overdeck_actual. Stop and report this via pan tell; do not commit or push from this worktree." >&2',
  '        exit 1',
  '      fi',
  '    fi',
  // PAN-5698: a push falls through to the push guard.
  '    [ "$_overdeck_git_command" = push ] || exec "$_OVERDECK_REAL_GIT" "$@"',
  '    ;;',
  'esac',
];

/** The branch check, escaped for the launcher's unquoted heredoc. */
function branchCheckShimLines(): string[] {
  return BRANCH_CHECK_SH.map((line) => line.replace(/\$/g, '\\$'));
}

/**
 * The shim's subcommand finder: prints the first plain word after git's global
 * options. Already escaped for the launcher's unquoted heredoc. Shared by the
 * agent shim and the conversation shim (PAN-5281).
 */
const FIND_COMMAND_SHIM_LINES: readonly string[] = [
  '_overdeck_git_find_command() {',
  '  while [ "\\$#" -gt 0 ]; do',
  '    case "\\$1" in',
  '      -C|-c|--git-dir|--work-tree|--namespace|--config-env|--super-prefix|--attr-source)',
  '        shift',
  '        [ "\\$#" -gt 0 ] && shift',
  '        ;;',
  '      -C?*|-c?*|--git-dir=*|--work-tree=*|--namespace=*|--config-env=*|--super-prefix=*|--attr-source=*)',
  '        shift',
  '        ;;',
  '      --)',
  '        shift',
  '        break',
  '        ;;',
  '      -*)',
  '        shift',
  '        ;;',
  '      *)',
  '        printf "%s\\n" "\\$1"',
  '        return',
  '        ;;',
  '    esac',
  '  done',
  '  [ "\\$#" -gt 0 ] && printf "%s\\n" "\\$1"',
  '}',
];

/**
 * PAN-5281: add `--trailer "<key>: <value>"` right after the `commit`
 * subcommand, and prepend `-c trailer.<key>.ifexists=addIfDifferent` so an
 * amend never duplicates it and `-c trailer.<key>.ifmissing=add` so a
 * configured `trailer.ifmissing=doNothing` cannot drop it. The option walk mirrors
 * `_overdeck_git_find_command`. POSIX sh has no arrays, so the arguments are
 * rotated through `set --`: each one is shifted off the front and appended
 * to the back, and the trailer is appended right after the subcommand.
 * Inline on purpose: `set --` inside a function cannot change the script's
 * `"$@"`. Every `$` is a runtime expansion, escaped by `trailerShimLines`.
 */
const TRAILER_SH = [
  // PAN-6715: no trailer when the commit's repository is in the baked opt-out list.
  '_ot_on="$_OVERDECK_GIT_TRAILERS"',
  'if [ "$_overdeck_git_command" = "commit" ] && [ "$_ot_on" = "1" ] && [ -n "$_OVERDECK_TRAILER_OFF" ]; then',
  '  _ot_dir="$(_overdeck_common_dir "$@")"',
  '  if [ -n "$_ot_dir" ]; then',
  '    case "$_OVERDECK_TRAILER_OFF" in *":$_ot_dir:"*) _ot_on=0 ;; esac',
  '  fi',
  'fi',
  'if [ "$_overdeck_git_command" = "commit" ] && [ "$_ot_on" = "1" ]; then',
  '  _ot_n=$#',
  '  _ot_state=opts',
  '  while [ "$_ot_n" -gt 0 ]; do',
  '    _ot_arg="$1"',
  '    shift',
  '    _ot_n=$((_ot_n - 1))',
  '    set -- "$@" "$_ot_arg"',
  '    case "$_ot_state" in',
  '      value) _ot_state=opts ;;',
  '      opts)',
  '        case "$_ot_arg" in',
  '          -C|-c|--git-dir|--work-tree|--namespace|--config-env|--super-prefix|--attr-source) _ot_state=value ;;',
  '          --) _ot_state=cmd ;;',
  '          -*) ;;',
  '          *) set -- "$@" --trailer "$_OVERDECK_TRAILER_KEY: $_OVERDECK_TRAILER_VALUE"; _ot_state=done ;;',
  '        esac',
  '        ;;',
  '      cmd) set -- "$@" --trailer "$_OVERDECK_TRAILER_KEY: $_OVERDECK_TRAILER_VALUE"; _ot_state=done ;;',
  '    esac',
  '  done',
  '  set -- -c "trailer.$_OVERDECK_TRAILER_KEY.ifexists=addIfDifferent" -c "trailer.$_OVERDECK_TRAILER_KEY.ifmissing=add" "$@"',
  'fi',
];

/** The trailer rewrite with its key and value baked in, escaped for the unquoted heredoc. */
function trailerShimLines(key: 'Overdeck-Agent' | 'Overdeck-Conversation', value: string): string[] {
  return [
    `_OVERDECK_TRAILER_KEY=${key}`,
    `_OVERDECK_TRAILER_VALUE=${heredocShellQuote(value)}`,
    ...TRAILER_SH.map((line) => line.replace(/\$/g, '\\$')),
  ];
}

/**
 * PAN-6715: launcher lines that resolve each opted-out path to its canonical common git dir
 * into `_OVERDECK_TRAILER_OFF` (`:a:b:`, or empty). Needs `_OVERDECK_REAL_GIT`. A missing or
 * non-repository path is skipped without failing a `set -e` launcher.
 */
function trailerOptOutLauncherLines(optOut: TrailerOptOut): string[] {
  if (optOut === 'all' || optOut.length === 0) return ['_OVERDECK_TRAILER_OFF=""'];
  return [
    '_OVERDECK_TRAILER_OFF=""',
    `for _overdeck_off_path in ${optOut.map(shellQuote).join(' ')}; do`,
    '  _overdeck_off_dir="$(cd "$_overdeck_off_path" 2>/dev/null && _overdeck_c="$("$_OVERDECK_REAL_GIT" rev-parse --git-common-dir 2>/dev/null)" && [ -n "$_overdeck_c" ] && cd "$_overdeck_c" 2>/dev/null && pwd -P)" || _overdeck_off_dir=""',
    '  if [ -n "$_overdeck_off_dir" ]; then _OVERDECK_TRAILER_OFF="${_OVERDECK_TRAILER_OFF:-:}$_overdeck_off_dir:"; fi',
    'done',
  ];
}

/** The `commit --trailer` probe, omitted when the opt-out is 'all' so trailers stay off (PAN-6715). */
function trailerProbeLines(optOut: TrailerOptOut): string[] {
  return optOut === 'all' ? [] : ['case "$("$_OVERDECK_REAL_GIT" commit -h 2>&1)" in *--trailer*) _OVERDECK_GIT_TRAILERS=1 ;; esac'];
}

/**
 * PAN-4343: the `gh` shim's grant-label deny. `released`, `auto-merge`,
 * `hold-for-uat` and `vetoed` (PAN-5325) carry operator decisions, so adding
 * or removing one is refused:
 *   - `gh issue|pr edit|create|new` label flags: repeated, comma and quoted
 *     lists, `=`, attached and clustered (`-fl`) forms, any case. `--recover`
 *     is refused whole, because its file can carry labels;
 *   - `gh label edit|delete` naming one, which changes it on every issue;
 *   - `gh api` calls whose effective method is not GET, with a label carrier (a
 *     `labels…=` or `new_name=` field, a `labels/<name>` path, or a file sent to
 *     an issue or label endpoint) naming one;
 *   - `gh api` calls that replace or clear an issue's whole label list, which
 *     would drop one without naming it;
 *   - GraphQL label writes, whatever the label: they name labels by id, so the
 *     shim cannot tell which one is meant;
 *   - a body it cannot read (stdin, a pipe) sent to one of those endpoints.
 * A refusal exits 1 before the ledger append, so it is never counted. Plain
 * POSIX sh; every `$` is a runtime expansion, escaped by
 * `grantLabelDenyShimLines`.
 */
const GRANT_LABEL_DENY_SH = [
  '_overdeck_gh_refuse() {',
  '  echo "Overdeck refused gh: \'$1\' is an operator grant label (released, auto-merge, hold-for-uat, vetoed). Only the operator adds or removes it. Ask the operator instead of changing it." >&2',
  '  exit 1',
  '}',
  '_overdeck_gh_refuse_unseen() {',
  '  echo "Overdeck refused gh: $1, so it could change an operator grant label (released, auto-merge, hold-for-uat, vetoed). $2" >&2',
  '  exit 1',
  '}',
  '_overdeck_gh_grant_in() {',
  // gh reads a label list as CSV, so a quoted item is the bare label.
  '  _og_list="$(printf \'%s\' "$1" | tr -d \'[:space:]\\042\' | tr \'[:upper:]\' \'[:lower:]\')"',
  '  _og_ifs="$IFS"; IFS=\',\'',
  '  for _og_v in $_og_list; do',
  '    case "$_og_v" in',
  '      released|auto-merge|hold-for-uat|vetoed) IFS="$_og_ifs"; printf \'%s\\n\' "$_og_v"; return 0 ;;',
  '    esac',
  '  done',
  '  IFS="$_og_ifs"',
  '  return 1',
  '}',
  'case "$_overdeck_gh_cmd:$_overdeck_gh_sub" in',
  '  issue:edit|issue:create|issue:new|pr:edit|pr:create|pr:new)',
  '    _og_next=0',
  '    for _og_arg in "$@"; do',
  '      if [ "$_og_next" = 1 ]; then',
  '        _og_next=0',
  '        _og_hit="$(_overdeck_gh_grant_in "$_og_arg")" && _overdeck_gh_refuse "$_og_hit"',
  '        continue',
  '      fi',
  // -d, -e, -f and -w take no value, so -l can follow them in one cluster.
  '      while :; do case "$_og_arg" in -[defw]?*) _og_arg="-${_og_arg#-?}" ;; *) break ;; esac; done',
  '      case "$_og_arg" in',
  '        --add-label|--remove-label|--label|-l) _og_next=1 ;;',
  '        --add-label=*|--remove-label=*|--label=*)',
  '          _og_hit="$(_overdeck_gh_grant_in "${_og_arg#*=}")" && _overdeck_gh_refuse "$_og_hit" ;;',
  '        -l?*)',
  '          _og_v="${_og_arg#-l}"; _og_v="${_og_v#=}"',
  '          _og_hit="$(_overdeck_gh_grant_in "$_og_v")" && _overdeck_gh_refuse "$_og_hit" ;;',
  '        --recover|--recover=*)',
  '          _overdeck_gh_refuse_unseen "a --recover file can carry labels" "Pass the title, body and labels as flags instead." ;;',
  '      esac',
  '    done',
  '    ;;',
  '  label:edit|label:delete)',
  '    _og_next=0',
  '    for _og_arg in "$@"; do',
  '      if [ "$_og_next" = 1 ]; then _og_next=0; continue; fi',
  '      case "$_og_arg" in',
  '        -d|--description|-c|--color|-R|--repo) _og_next=1; continue ;;',
  '        --name=*) _og_arg="${_og_arg#--name=}" ;;',
  '        -n?*) _og_arg="${_og_arg#-n}"; _og_arg="${_og_arg#=}" ;;',
  '      esac',
  '      _og_hit="$(_overdeck_gh_grant_in "$_og_arg")" && _overdeck_gh_refuse "$_og_hit"',
  '    done',
  '    ;;',
  '  api:*)',
  '    _og_method="$(_overdeck_gh_api_method "$@")"',
  '    if [ "$_og_method" != GET ]; then',
  '      _og_hit=""; _og_set=0',
  '      _og_path="$(_overdeck_gh_api_path)"',
  '      case "$_og_path" in',
  '        */labels/?*)',
  '          _og_v="${_og_path##*/labels/}"',
  '          _og_hit="$(_overdeck_gh_grant_in "${_og_v%%/*}")" ;;',
  '      esac',
  // Only a field's name says it carries labels: a comment may mention one.
  '      for _og_arg in "$@"; do',
  '        case "$_og_arg" in *=*) ;; *) continue ;; esac',
  '        _og_low="$(_overdeck_gh_api_field "$_og_arg" | tr \'[:upper:]\' \'[:lower:]\')"',
  '        case "${_og_low%%=*}" in',
  '          *labels*|new_name)',
  '            _og_set=1',
  '            case "${_og_low#*=}" in',
  '              *released*) _og_hit=released ;;',
  '              *auto-merge*) _og_hit=auto-merge ;;',
  '              *hold-for-uat*) _og_hit=hold-for-uat ;;',
  '              *vetoed*) _og_hit=vetoed ;;',
  '            esac',
  '            ;;',
  '        esac',
  '      done',
  '      [ -z "$_og_hit" ] || _overdeck_gh_refuse "$_og_hit"',
  '      _og_kind=""',
  '      case "$_og_path" in',
  '        */graphql/) _og_kind=graphql ;;',
  '        */labels/*) _og_kind=rest ;;',
  '        */issues/*/?*/) ;;',
  '        */issues/*) _og_kind=rest ;;',
  '      esac',
  '      if [ -n "$_og_kind" ]; then',
  '        _og_files="$(_overdeck_gh_api_files "$@")"',
  '        case "$_og_files" in',
  '          *overdeck-unreadable-body*)',
  '            _overdeck_gh_refuse_unseen "the shim cannot read this request\'s body" "Pass it as fields, or with --input and a regular file." ;;',
  '        esac',
  '        if [ "$_og_kind" = graphql ]; then',
  '          case "$(_overdeck_gh_api_query "$@")" in',
  '            *addLabelsToLabelable*|*removeLabelsFromLabelable*|*clearLabelsFromLabelable*|*updateLabel*|*deleteLabel*|*labelIds*)',
  '              _overdeck_gh_refuse_unseen "a GraphQL label write names the label by id" "Use gh issue edit or gh pr edit with --add-label or --remove-label." ;;',
  '          esac',
  '        else',
  '          case "$(printf \'%s\' "$_og_files" | tr \'[:upper:]\' \'[:lower:]\')" in',
  '            *\'"released"\'*) _overdeck_gh_refuse released ;;',
  '            *\'"auto-merge"\'*) _overdeck_gh_refuse auto-merge ;;',
  '            *\'"hold-for-uat"\'*) _overdeck_gh_refuse hold-for-uat ;;',
  '            *\'"vetoed"\'*) _overdeck_gh_refuse vetoed ;;',
  '            *\'"labels"\'*) _og_set=1 ;;',
  '          esac',
  '          case "$_og_method:$_og_path" in',
  '            PUT:*/issues/*/labels/|DELETE:*/issues/*/labels/) _og_set=2 ;;',
  '            PATCH:*/labels/*) ;;',
  '            PATCH:*) [ "$_og_set" = 0 ] || _og_set=2 ;;',
  '          esac',
  '          [ "$_og_set" != 2 ] ||',
  '            _overdeck_gh_refuse_unseen "this call replaces every label on the issue" "Use gh issue edit or gh pr edit with --add-label or --remove-label."',
  '        fi',
  '      fi',
  '    fi',
  '    ;;',
  'esac',
];

/** The grant-label deny, escaped for the launcher's unquoted heredoc. */
function grantLabelDenyShimLines(): string[] {
  return GRANT_LABEL_DENY_SH.map((line) => line.replace(/\$/g, '\\$'));
}

/**
 * Emit the launcher lines that materialize and install the per-agent git guard.
 *
 * @param agentId   Owning agent id — the guard lives in `~/.overdeck/agents/<id>/git-guard`.
 * @param guardRoot The agent's worktree. Only git commands targeting this
 *                  directory (or a descendant) are guarded.
 * @param mode      `read-only` refuses every non-read git subcommand in `guardRoot`.
 * @param role      The agent's role. Every role except `ship` (the merge
 *                  specialist) gets the destructive `gh` deny (PAN-5698); an
 *                  omitted role gets it too.
 * @param guardedRoots PAN-6944: every member worktree of a spanning issue, home first. Absent or
 *                  empty keeps the single-root shim unchanged.
 */
export function buildGitGuardLines(agentId: string, guardRoot: string, mode: GitGuardMode = 'default', role?: Role, trailerOptOut: TrailerOptOut = [], guardedRoots?: readonly GuardedRoot[]): string[] {
  const readOnly = mode === 'read-only';
  const guardDir = agentGuardDir(agentId);
  const guardPath = join(guardDir, 'git');
  const splitCheckouts = resolveSplitCheckouts();

  return [
    // Drop guard dirs inherited from whoever spawned us (the Flywheel
    // orchestrator, most often) so this agent runs behind its own guard only.
    // This MUST precede `command -v git`, or the agent's guard would resolve
    // "real git" to the foreign shim and delegate every call back into it.
    ...dropInheritedGuardDirLines(),
    '_OVERDECK_REAL_GIT="$(command -v git)"',
    // PAN-5281: `commit --trailer` needs git 2.32; probe once at launch so an
    // older git commits without the trailer instead of failing every commit.
    '_OVERDECK_GIT_TRAILERS=0',
    ...trailerProbeLines(trailerOptOut),
    ...trailerOptOutLauncherLines(trailerOptOut),
    // PAN-7128: the common git dirs of push_policy: operator repositories, whose pushes the shims refuse.
    ...operatorPushLauncherLines(resolveOperatorPushRepos()),
    ...issuesRepoLauncherLines(splitCheckouts),
    // Resolve the worktree once, at launch, so the shim compares canonical paths.
    `_OVERDECK_GUARD_ROOT="$(cd ${shellQuote(guardRoot)} 2>/dev/null && pwd -P)"`,
    `[ -n "$_OVERDECK_GUARD_ROOT" ] || _OVERDECK_GUARD_ROOT=${shellQuote(guardRoot)}`,
    // Resolve the guarded repository's common git dir once: read-only mode
    // guards the whole repository, and default mode guards its pushes. Empty,
    // without failing a `set -e` launcher, when the root is not a repository.
    `_OVERDECK_GUARD_COMMON="$(cd ${shellQuote(guardRoot)} 2>/dev/null && _overdeck_c="$("$_OVERDECK_REAL_GIT" rev-parse --git-common-dir 2>/dev/null)" && [ -n "$_overdeck_c" ] && cd "$_overdeck_c" 2>/dev/null && pwd -P)" || _OVERDECK_GUARD_COMMON=""`,
    `mkdir -p ${shellQuote(guardDir)}`,
    `cat > ${shellQuote(guardPath)} <<EOF`,
    '#!/bin/sh',
    '_OVERDECK_REAL_GIT="$_OVERDECK_REAL_GIT"',
    '_OVERDECK_GUARD_ROOT="$_OVERDECK_GUARD_ROOT"',
    '_OVERDECK_GIT_TRAILERS="$_OVERDECK_GIT_TRAILERS"',
    '_OVERDECK_GUARD_COMMON="$_OVERDECK_GUARD_COMMON"',
    '_OVERDECK_TRAILER_OFF="$_OVERDECK_TRAILER_OFF"',
    ...gitPushMarkShimLines(guardDir),
    'if [ "\\$OVERDECK_PAN_GIT_OP" = "1" ]; then',
    '  exec "\\$_OVERDECK_REAL_GIT" "\\$@"',
    'fi',
    ...FIND_COMMAND_SHIM_LINES,
    // Which directory does this invocation actually operate on? `-C` values
    // accumulate relative to the previous one, exactly as real git resolves them.
    '_overdeck_git_target_dir() {',
    '  _overdeck_dir="\\$(pwd -P 2>/dev/null || pwd)"',
    '  while [ "\\$#" -gt 0 ]; do',
    '    case "\\$1" in',
    '      -C)',
    '        shift',
    '        [ "\\$#" -gt 0 ] || break',
    '        case "\\$1" in',
    '          /*) _overdeck_dir="\\$1" ;;',
    '          *) _overdeck_dir="\\$_overdeck_dir/\\$1" ;;',
    '        esac',
    '        shift',
    '        ;;',
    '      -C?*)',
    '        _overdeck_c_value="\\${1#-C}"',
    '        case "\\$_overdeck_c_value" in',
    '          /*) _overdeck_dir="\\$_overdeck_c_value" ;;',
    '          *) _overdeck_dir="\\$_overdeck_dir/\\$_overdeck_c_value" ;;',
    '        esac',
    '        shift',
    '        ;;',
    '      -c|--git-dir|--work-tree|--namespace|--config-env|--super-prefix|--attr-source)',
    '        shift',
    '        [ "\\$#" -gt 0 ] && shift',
    '        ;;',
    '      -c?*|--git-dir=*|--work-tree=*|--namespace=*|--config-env=*|--super-prefix=*|--attr-source=*)',
    '        shift',
    '        ;;',
    '      --)',
    '        break',
    '        ;;',
    '      -*)',
    '        shift',
    '        ;;',
    '      *)',
    '        break',
    '        ;;',
    '    esac',
    '  done',
    '  if [ -d "\\$_overdeck_dir" ]; then',
    '    (cd "\\$_overdeck_dir" 2>/dev/null && pwd -P) || printf "%s\\n" "\\$_overdeck_dir"',
    '  else',
    '    printf "%s\\n" "\\$_overdeck_dir"',
    '  fi',
    '}',
    ...commonDirShimLines(),
    '_overdeck_git_command="\\$(_overdeck_git_find_command "\\$@")"',
    // PAN-5281: rewrite "$@" once, before every exit site, so each `exec` of a
    // commit carries the Overdeck-Agent trailer.
    ...trailerShimLines('Overdeck-Agent', agentId),
    ...operatorPushShimLines(),
    ...privateTicketShimLines(),
    ...(readOnly ? readOnlyShimLines(guardedRoots) : [
      ...pushGuardShimLines(),
      'case "\\$_overdeck_git_command" in',
      '  rebase|stash|reset|commit|push|merge|cherry-pick) ;;',
      '  *) exec "\\$_OVERDECK_REAL_GIT" "\\$@" ;;',
      'esac',
      // Outside the agent's own worktree the guard has no business firing — that
      // is someone else's repository, most often a test fixture's temp repo.
      // PAN-5698: except a push from another checkout of the guarded repository.
      ...(guardedRoots?.length ? memberGuardDispatchLines(guardedRoots) : [
        '_overdeck_git_target="\\$(_overdeck_git_target_dir "\\$@")"',
        'case "\\$_overdeck_git_target" in',
        '  "\\$_OVERDECK_GUARD_ROOT"|"\\$_OVERDECK_GUARD_ROOT"/*) ;;',
        '  *)',
        '    if [ "\\$_overdeck_git_command" = push ] && [ -n "\\$_OVERDECK_GUARD_COMMON" ] && [ "\\$(_overdeck_common_dir "\\$@")" = "\\$_OVERDECK_GUARD_COMMON" ]; then',
        '      _overdeck_push_check "\\$@"',
        '    fi',
        '    exec "\\$_OVERDECK_REAL_GIT" "\\$@"',
        '    ;;',
        'esac',
      ]),
      ...branchCheckShimLines(),
      'if [ "\\$_overdeck_git_command" = push ]; then',
      '  _overdeck_push_check "\\$@"',
      '  exec "\\$_OVERDECK_REAL_GIT" "\\$@"',
      'fi',
      'case "\\$_overdeck_git_command" in',
      '  rebase)',
      '    echo "Overdeck agents must not run git rebase directly. Use pan sync-main to sync main or pan done to submit." >&2',
      '    exit 1',
      '    ;;',
      '  stash)',
      '    _overdeck_stash_sub=""',
      '    _overdeck_after_stash=0',
      '    for _overdeck_git_arg in "\\$@"; do',
      '      if [ "\\$_overdeck_after_stash" = "1" ]; then',
      '        case "\\$_overdeck_git_arg" in',
      '          -*) ;;',
      '          *)',
      '            _overdeck_stash_sub="\\$_overdeck_git_arg"',
      '            break',
      '            ;;',
      '        esac',
      '      elif [ "\\$_overdeck_git_arg" = "stash" ]; then',
      '        _overdeck_after_stash=1',
      '      fi',
      '    done',
      '    case "\\$_overdeck_stash_sub" in',
      '      list|show)',
      '        ;;',
      '      *)',
      '        echo "Overdeck agents must not run git stash directly (read-only stash list/show are allowed). Use pan sync-main to sync main or pan done to submit." >&2',
      '        exit 1',
      '        ;;',
      '    esac',
      '    ;;',
      '  reset)',
      '    for _overdeck_git_arg in "\\$@"; do',
      '      if [ "\\$_overdeck_git_arg" = "--hard" ]; then',
      '        echo "Overdeck agents must not run git reset --hard. Commit, explicitly discard, or surface the state instead." >&2',
      '        exit 1',
      '      fi',
      '    done',
      '    ;;',
      'esac',
      'exec "\\$_OVERDECK_REAL_GIT" "\\$@"',
    ]),
    'EOF',
    `chmod 0755 ${shellQuote(guardPath)}`,
    ...buildGhShimLines(agentId, guardDir, true, role !== 'ship', { kind: 'agent', id: agentId }, [...operatorPrShimLines(), ...issuesRepoShimLines(splitCheckouts), ...privateTicketGhShimLines()], readsOnlyTrustedText(agentId, role), role !== 'ship'),
    prependPathLine(guardDir),
  ];
}

/**
 * PAN-6874: launcher lines that put the launcher's own guard directory first on PATH, once. The
 * launcher runs them after its last PATH change: the harness binary's directory, which can hold
 * the real `git` and `gh` too (Homebrew), goes first before that. Empty without agent or
 * conversation shims. The shims keep the real binaries they resolved when they were written.
 */
export function guardFirstPathLines(owner: { agentId?: string; conversationId?: string }): string[] {
  const guardDir = owner.conversationId ? conversationGuardDir(owner.conversationId) : owner.agentId ? agentGuardDir(owner.agentId) : null;
  return guardDir ? [...dropInheritedGuardDirLines(), prependPathLine(guardDir)] : [];
}

function agentGuardDir(agentId: string): string {
  return join(getOverdeckHome(), 'agents', agentId, 'git-guard');
}

function conversationGuardDir(conversationId: string): string {
  return join(getOverdeckHome(), 'conversations', conversationId, 'git-guard');
}

function prependPathLine(dir: string): string {
  return `export PATH="${bashPathEntry(dir).replace(/([\\"$`])/g, '\\$1')}:$PATH"`;
}

/** Launcher lines that remove every `…/git-guard` dir from PATH. */
function dropInheritedGuardDirLines(): string[] {
  return [
    'IFS=\':\' read -r -a _overdeck_path_segments <<< "$PATH"',
    '_overdeck_kept_path=()',
    'for _overdeck_path_segment in "${_overdeck_path_segments[@]}"; do',
    '  [[ "$_overdeck_path_segment" == */git-guard ]] || _overdeck_kept_path+=("$_overdeck_path_segment")',
    'done',
    'PATH="$(IFS=\':\'; echo "${_overdeck_kept_path[*]}")"',
    'unset _overdeck_path_segments _overdeck_kept_path _overdeck_path_segment',
  ];
}

/**
 * PAN-4343 / PAN-5281: the conversation shims — the `gh` shim and a
 * trailer-only `git` shim. Conversations get no git guard (they are operator
 * sessions), so the git shim refuses nothing: it adds
 * `Overdeck-Conversation: <id>` to `git commit` and execs the real git. The
 * Flywheel runs as a conversation, so its `gh` shim needs the grant-label
 * deny. The directory is named `git-guard` so the launcher prelude and
 * `pan restart` strip it from inherited PATHs.
 *
 * `conversationId` is the terminal session; `cacheOwner` is the conversation's
 * name, which its isolation cache directory is named after.
 */
export function buildConversationShimLines(conversationId: string, denyGrantLabels: boolean, trailerOptOut: TrailerOptOut = [], cacheOwner: string = conversationId): string[] {
  const guardDir = conversationGuardDir(conversationId);
  const gitPath = join(guardDir, 'git');
  const splitCheckouts = resolveSplitCheckouts();
  return [
    // Drop inherited guard dirs first, so "real git"/"real gh" is never a foreign shim.
    ...dropInheritedGuardDirLines(),
    `mkdir -p ${shellQuote(guardDir)}`,
    '_OVERDECK_REAL_GIT="$(command -v git 2>/dev/null || true)"',
    'if [ -n "$_OVERDECK_REAL_GIT" ]; then',
    '_OVERDECK_GIT_TRAILERS=0',
    ...trailerProbeLines(trailerOptOut),
    ...trailerOptOutLauncherLines(trailerOptOut),
    `cat > ${shellQuote(gitPath)} <<EOF`,
    '#!/bin/sh',
    '_OVERDECK_REAL_GIT="$_OVERDECK_REAL_GIT"',
    '_OVERDECK_GIT_TRAILERS="$_OVERDECK_GIT_TRAILERS"',
    '_OVERDECK_TRAILER_OFF="$_OVERDECK_TRAILER_OFF"',
    ...gitPushMarkShimLines(guardDir),
    'if [ "\\$OVERDECK_PAN_GIT_OP" = "1" ]; then',
    '  exec "\\$_OVERDECK_REAL_GIT" "\\$@"',
    'fi',
    ...FIND_COMMAND_SHIM_LINES,
    ...commonDirShimLines(),
    '_overdeck_git_command="\\$(_overdeck_git_find_command "\\$@")"',
    ...trailerShimLines('Overdeck-Conversation', conversationId),
    'exec "\\$_OVERDECK_REAL_GIT" "\\$@"',
    'EOF',
    `chmod 0755 ${shellQuote(gitPath)}`,
    'fi',
    ...issuesRepoLauncherLines(splitCheckouts),
    ...buildGhShimLines(conversationId, guardDir, denyGrantLabels, false, { kind: 'conversation', id: cacheOwner }, issuesRepoShimLines(splitCheckouts)),
    prependPathLine(guardDir),
  ];
}

/** Crash and rotation relaunches pass the role `work` for every agent, so the session name counts too. */
const readsOnlyTrustedText = (agentId: string, role: Role | undefined): boolean => role === 'review' || role === 'test' || /^agent-.+-(review(-[a-z]+)?|test)$/i.test(agentId);

/** Quote a value for a shim written through the launcher's unquoted heredoc. */
function heredocShellQuote(value: string): string {
  return shellQuote(value).replace(/[\\$`]/g, '\\$&');
}

/**
 * PAN-4264: the `gh` shim beside the git guard. Each agent `gh` call appends
 * one line to the GitHub quota ledger (caller `agent`, its op and endpoint
 * family, estimated cost 1, outcome `unknown` because the shim `exec`s the real
 * gh and never sees its exit status), then execs the real gh with the same
 * arguments, so stdout, stderr and the exit code pass through untouched.
 *
 * With `denyGrantLabels` (every agent pane and the Flywheel conversation,
 * PAN-4343) the shim first refuses `gh` aliases (PAN-6861) and grant-label
 * writes (`GRANT_LABEL_DENY_SH`) and exits 1 before counting; `OVERDECK_GH_METERED` does not skip that
 * check. It is a PATH shim: an absolute `/usr/bin/gh` bypasses it.
 *
 * A reviewer's or tester's shim refuses reads of comments, reviews, discussions and issue text (PAN-7309,
 * PAN-7342, `launcher-gh-review-reads.ts`).
 *
 * Every shim, an operator conversation's included, then refuses watch modes and
 * the same read within 30 s (PAN-6698, `launcher-gh-shim-limits.ts`). The reads that are left go through the
 * dashboard server when it is there (PAN-7439, `launcher-gh-local-door.ts`), which writes their ledger lines.
 *
 * The ledger directory is resolved here, at launch, and baked in as a literal.
 * The sandbox of an isolated agent cannot write it, so the shim falls back to
 * the agent's own ledger directory (PAN-6862, `github-quota/agent-ledger.ts`);
 * an unsandboxed shim always succeeds in the first one. The shim never reads
 * `$OVERDECK_HOME` at call time, so a polluted temp home in an agent shell
 * cannot redirect agent counts. Emitted after the inherited
 * guard dirs are dropped from PATH, so "real gh" is never another agent's shim.
 */
function buildGhShimLines(agentId: string, guardDir: string, denyGrantLabels: boolean, denyDestructive: boolean, ledgerOwner: AgentLedgerOwner, refusalLines: readonly string[] = [], refuseText = false, localDoor = true): string[] {
  const ghPath = join(guardDir, 'gh');
  const ledgerDirs = [getGitHubQuotaDir(), agentLedgerDir(ledgerOwner)].map(heredocShellQuote);
  const agentArg = heredocShellQuote(agentId.replace(/["\\]/g, ''));
  const stampDir = join(guardDir, 'gh-stamps');
  const stampDirs = [stampDir, join(getOverdeckHome(), 'tmp', 'gh-stamps', agentId)];
  return [
    '_OVERDECK_REAL_GH="$(command -v gh 2>/dev/null || true)"',
    'if [ -n "$_OVERDECK_REAL_GH" ]; then',
    `mkdir -p ${shellQuote(stampDir)}`,
    ...ghLocalDoorLauncherLines(guardDir),
    `cat > ${shellQuote(ghPath)} <<EOF`,
    '#!/bin/sh',
    '_OVERDECK_REAL_GH="$_OVERDECK_REAL_GH"',
    ...ghSubcommandShimLines(),
    ...ghApiMethodShimLines(),
    // Refuse before counting: a refused call never reached GitHub.
    ...refusalLines,
    // Before the other refusals: only this one speaks on stdout.
    ...(refuseText ? ghReviewReadsShimLines() : []),
    ...(denyGrantLabels ? [...ghAliasDenyShimLines(), ...grantLabelDenyShimLines()] : []),
    ...(denyDestructive ? ghDestructiveDenyShimLines() : []),
    ...ghWatchDenyShimLines(),
    ...ghRepeatLimitShimLines(stampDirs.map(heredocShellQuote)),
    // The reads of the merge specialist guard an action, so they never come from the server.
    ...(localDoor ? ghLocalDoorShimLines(agentId, guardDir) : []),
    ...ghLedgerFieldsShimLines(),
    // runGh sets OVERDECK_GH_METERED=1 on its own exec: that call is already
    // in the ledger under its real caller, so the shim must not count it again.
    'if [ "\\$OVERDECK_GH_METERED" != "1" ]; then',
    `_ogl_line="\\$(printf '{"ts":"%s","pid":%s,"kind":"call","caller":"agent","agent":"%s","pool":"user","bucket":"%s","cost":1,"estimated":true,"outcome":"unknown","op":"%s","family":"%s"}' "\\$(date -u +%Y-%m-%dT%H:%M:%SZ)" "\\$\\$" ${agentArg} "\\$_overdeck_gh_bucket" "\\$_overdeck_gh_op" "\\$_overdeck_gh_family")"`,
    '_ogl_file="ledger-\\$(date -u +%Y%m%d%H).jsonl"',
    `for _ogl_dir in ${ledgerDirs.join(' ')}; do`,
    '  [ -d "\\$_ogl_dir" ] || mkdir -p "\\$_ogl_dir" 2>/dev/null',
    '  { printf \'%s\\n\' "\\$_ogl_line" >> "\\$_ogl_dir/\\$_ogl_file"; } 2>/dev/null && break',
    'done',
    'fi',
    'exec "\\$_OVERDECK_REAL_GH" "\\$@"',
    'EOF',
    `chmod 0755 ${shellQuote(ghPath)}`,
    'fi',
  ];
}
