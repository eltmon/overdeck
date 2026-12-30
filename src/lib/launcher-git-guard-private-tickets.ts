/**
 * PAN-8090: the agent shims refuse `git push` to the agents of a private ticket. Their commits are compared with the
 * ticket before they leave this computer, and only Overdeck's own doors do that (`work/ticket-text-check.ts`).
 *
 * The launcher writes the prefixes of split projects into the shim once, and the shim compares `OVERDECK_ISSUE_ID`, so
 * a member repository of another project is covered too. An operator's conversation has no ticket and is not limited.
 * `OVERDECK_PAN_GIT_OP=1` passes before these lines. Without a split project no line is written.
 *
 * The `gh` shim refuses them what would put their own words into the code repository: texts of pull requests, issues
 * and comments anywhere but in the repository of the tickets, and commits made through the API. `OVERDECK_GH_METERED=1`
 * passes, because `runGh` sets it for Overdeck's own calls.
 *
 * Plain POSIX sh; every `$` in the shim lines is a runtime expansion, escaped for the launcher's unquoted heredoc.
 */
import { projectIssuePrefixes } from './project-tracker-type.js';
import { isSplitProject, ticketsNameOf } from './projects/issues-repo.js';
import { loadProjectsConfigSync, type ProjectsConfig } from './projects.js';

/**
 * The issue prefixes of split projects, each with the repositories of its tickets. Empty when projects.yaml cannot be
 * read: then the shim refuses every push.
 */
export function splitProjectTickets(load: () => ProjectsConfig = loadProjectsConfigSync): Map<string, string[]> {
  const found = new Map<string, string[]>();
  try {
    for (const [key, project] of Object.entries(load().projects ?? {})) {
      if (!isSplitProject(project)) continue;
      const repository = ticketsNameOf(project)?.toLowerCase();
      for (const prefix of projectIssuePrefixes(key, project).map((one) => one.toUpperCase())) {
        if (!/^[A-Z0-9_-]+$/.test(prefix)) continue;
        found.set(prefix, [...(found.get(prefix) ?? []), ...(repository && /^[\w.-]+\/[\w.-]+$/.test(repository) ? [repository] : [])]);
      }
    }
    return found;
  } catch {
    return new Map(); // `resolveOperatorPushRepos` answers `all` for the same file.
  }
}

export const splitProjectPrefixes = (load?: () => ProjectsConfig): string[] => [...splitProjectTickets(load).keys()];

/** `git` shim lines, after `_overdeck_git_command` exists. */
export function privateTicketShimLines(prefixes: readonly string[] = splitProjectPrefixes()): string[] {
  if (prefixes.length === 0) return [];
  return [
    'if [ "$_overdeck_git_command" = push ]; then',
    '  case "$(printf "%s" "${OVERDECK_ISSUE_ID:-}" | tr "[:lower:]" "[:upper:]")" in',
    `    ${prefixes.map((prefix) => `${prefix}-*`).join('|')})`,
    '      echo "Overdeck refused git push: this ticket is private, and its commits are checked for its text first. Run: pan task push $OVERDECK_ISSUE_ID" >&2',
    '      exit 1 ;;',
    '  esac',
    'fi',
  ].map((line) => line.replace(/\$/g, '\\$'));
}

/** Says no, and what to do instead. */
const GH_WRITES_SH = [
  '_overdeck_gh_refuse_private() {',
  '  echo "Overdeck refused gh $1: this ticket is private, and people read the code repository who may not read it. Publish with pan task push $OVERDECK_ISSUE_ID; Overdeck opens the pull request and writes its text. Ask the operator with pan ask $OVERDECK_ISSUE_ID. Comments on the ticket itself need --repo with the repository of the tickets." >&2',
  '  exit 1',
  '}',
  '_overdeck_gh_is_tickets() {',
  '  case " $_opt_tickets " in *" $(printf "%s" "$1" | tr "[:upper:]" "[:lower:]") "*) return 0 ;; *) return 1 ;; esac',
  '}',
  // Whether an issue command names the repository of the tickets, with `--repo` or in the address of the ticket.
  // The value of a text flag is skipped: a comment may hold an address or a flag.
  '_overdeck_gh_issue_in_tickets() {',
  '  _opt_repo=""; _opt_next=""',
  '  for _opt_arg in "$@"; do',
  '    case "$_opt_next" in',
  '      repo) _opt_next=""; _opt_repo="$_opt_arg"; continue ;;',
  '      value) _opt_next=""; continue ;;',
  '    esac',
  '    case "$_opt_arg" in',
  '      -R|--repo) _opt_next=repo ;;',
  '      --repo=*) _opt_repo="${_opt_arg#--repo=}" ;;',
  '      -R?*) _opt_repo="${_opt_arg#-R}"; _opt_repo="${_opt_repo#=}" ;;',
  '      -b|--body|-F|--body-file|-t|--title|-c|--comment|-l|--label|-a|--assignee|-m|--milestone|-p|--project|-T|--template|-r|--reason|--recover) _opt_next=value ;;',
  '      http://*/issues/*|https://*/issues/*)',
  '        _opt_url="${_opt_arg#*://*/}"; _overdeck_gh_is_tickets "${_opt_url%%/issues/*}" || return 1',
  '        _opt_repo="${_opt_repo:-${_opt_url%%/issues/*}}" ;;',
  '    esac',
  '  done',
  '  _opt_repo="${_opt_repo#*://}"; _opt_repo="${_opt_repo#github.com/}"',
  '  [ -n "$_opt_repo" ] && _overdeck_gh_is_tickets "${_opt_repo%.git}"',
  '}',
  '_overdeck_gh_check_private() {',
  '  for _opt_arg in "$@"; do case "$_opt_arg" in --help) return 0 ;; esac; done',
  '  case "$_overdeck_gh_cmd:$_overdeck_gh_sub" in',
  '    pr:create|pr:new|pr:edit|pr:comment|pr:review|pr:close|pr:reopen) _overdeck_gh_refuse_private "pr $_overdeck_gh_sub" ;;',
  '    issue:view|issue:list|issue:ls|issue:status) ;;',
  '    issue:?*) _overdeck_gh_issue_in_tickets "$@" || _overdeck_gh_refuse_private "issue $_overdeck_gh_sub" ;;',
  '    api:*)',
  '      _opt_path="$(_overdeck_gh_api_path)"',
  '      case "$_opt_path" in',
  '        */graphql/)',
  // A mutation names its target by an ID that says nothing about the repository.
  '          case "$(_overdeck_gh_api_query "$@" | tr "[:upper:]" "[:lower:]")" in',
  '            *overdeck-unreadable-body*|*mutation*pullrequest*|*mutation*comment*|*mutation*issue*|*mutation*commit*|*mutation*ref*) _overdeck_gh_refuse_private "api graphql" ;;',
  '          esac',
  '          return 0 ;;',
  '      esac',
  '      [ "$(_overdeck_gh_api_method "$@")" = GET ] && return 0',
  '      case "$_opt_path" in',
  '        */pulls/*|*/issues/*|*/comments/*|*/contents/*|*/git/*)',
  '          _opt_repo="${_opt_path#*/repos/}"; _opt_owner="${_opt_repo%%/*}"; _opt_repo="${_opt_repo#*/}"',
  '          _overdeck_gh_is_tickets "$_opt_owner/${_opt_repo%%/*}" || _overdeck_gh_refuse_private "api" ;;',
  '      esac ;;',
  '  esac',
  '}',
];

/** `gh` shim lines, after `ghSubcommandShimLines` and `ghApiMethodShimLines`. */
export function privateTicketGhShimLines(tickets: ReadonlyMap<string, readonly string[]> = splitProjectTickets()): string[] {
  if (tickets.size === 0) return [];
  return [
    ...GH_WRITES_SH,
    'if [ "$OVERDECK_GH_METERED" != "1" ]; then',
    '  case "$(printf "%s" "${OVERDECK_ISSUE_ID:-}" | tr "[:lower:]" "[:upper:]")" in',
    ...[...tickets].map(([prefix, repositories]) => `    ${prefix}-*) _opt_tickets="${repositories.join(' ')}"; _overdeck_gh_check_private "$@" ;;`),
    '  esac',
    'fi',
  ].map((line) => line.replace(/\$/g, '\\$'));
}
