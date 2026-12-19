/**
 * PAN-6698 Phase 3 (PAN-6858): the agent and conversation `gh` shim's polling
 * limits, and the operation and endpoint family it records on its ledger line.
 * `launcher-git-guard.ts` splices these into the shim, after the grant-label
 * and destructive denies and before the ledger append:
 *
 *   1. Watch modes are refused: `gh run watch` and `gh pr checks --watch` read
 *      GitHub every few seconds. `pan pr wait` and `pan ci wait` wait on
 *      webhooks instead.
 *   2. The same read-only call is refused within 30 s of the last one, from the
 *      same directory (`gh pr view` with no argument names a different PR in
 *      another checkout). Writes, log reads (an agent greps the same log more
 *      than once) and anything whose effect cannot be told from its arguments
 *      (`-F query=@file`, `--input`) are never limited, and neither is a call
 *      `runGh` made (`OVERDECK_GH_METERED=1`).
 *
 * The limit fails open: when the stamp cannot be read, computed or written, the
 * call runs. Stamps live in the guard directory. A sandboxed agent (PAN-5754)
 * cannot write there, so the shim falls back to a directory under
 * `<OVERDECK_HOME>/tmp`, which its sandbox allows. The order matters: an
 * unsandboxed shim always succeeds in the guard directory, so it never writes
 * to a path that a sandboxed agent could have replaced with a symlink.
 *
 * Plain POSIX sh; every `$` is a runtime expansion, escaped by the line
 * builders for the launcher's unquoted heredoc.
 */

/** Seconds in which an identical read-only `gh` call is refused. */
const REPEAT_WINDOW_SECONDS = 30;

function escapeForHeredoc(lines: readonly string[]): string[] {
  return lines.map((line) => line.replace(/\$/g, '\\$'));
}

/**
 * Sets `_overdeck_gh_cmd` and `_overdeck_gh_sub` to the command and subcommand
 * `gh` runs. Every deny and limit reads these, never `$1` and `$2` (PAN-6861).
 *
 * `gh` (cobra) looks for the command before it knows the command's flags, so up
 * to the subcommand every `--flag` and two-character `-f` without `=` takes the
 * next word, known or not: `gh -t x pr merge` runs `pr merge`. Only `--help` and
 * `--version` take none. Empty words are skipped, and `--` ends the search.
 *
 * For `gh api` the second one is the endpoint, found past the values of the
 * `api` flags; `-i` takes no value and may lead a cluster (`-iX DELETE`).
 * `ghCommandTokens` and `ghApiEndpoint` in `github-quota/family.ts` read the
 * same two words from the plain argument lists Overdeck itself builds.
 */
const GH_SUBCOMMAND_SH = [
  '_overdeck_gh_cmd=""; _overdeck_gh_sub=""; _ogs_skip=0',
  'for _ogs_arg in "$@"; do',
  '  if [ "$_ogs_skip" = 1 ]; then _ogs_skip=0; continue; fi',
  '  if [ "$_overdeck_gh_cmd" = api ]; then',
  '    while :; do case "$_ogs_arg" in -i?*) _ogs_arg="-${_ogs_arg#-i}" ;; *) break ;; esac; done',
  '    case "$_ogs_arg" in',
  '      -H|--header|-f|--raw-field|-F|--field|-q|--jq|-t|--template|-X|--method|--input|--cache|-p|--preview|--hostname)',
  '        _ogs_skip=1; continue ;;',
  "      ''|-*) continue ;;",
  '    esac',
  '  else',
  '    case "$_ogs_arg" in',
  '      --) break ;;',
  "      ''|--help|--version|-*=*) continue ;;",
  '      --*|-?) _ogs_skip=1; continue ;;',
  '      -*) continue ;;',
  '    esac',
  '  fi',
  '  if [ -n "$_overdeck_gh_cmd" ]; then _overdeck_gh_sub="$_ogs_arg"; break; fi',
  '  _overdeck_gh_cmd="$_ogs_arg"',
  'done',
];

export function ghSubcommandShimLines(): string[] {
  return escapeForHeredoc(GH_SUBCOMMAND_SH);
}

const GH_WATCH_DENY_SH = [
  '_overdeck_gh_refuse_watch() {',
  '  echo "Overdeck: gh $1 polls GitHub every few seconds and is refused. Use: pan pr wait <pr> --until checks   (or: pan ci wait <branch> --commit <sha>). It waits on webhooks without polling." >&2',
  '  exit 1',
  '}',
  'case "$_overdeck_gh_cmd $_overdeck_gh_sub" in',
  '  "run watch") _overdeck_gh_refuse_watch "run watch" ;;',
  '  "pr checks")',
  '    for _ogw_arg in "$@"; do',
  '      case "$_ogw_arg" in --watch|--watch=*) _overdeck_gh_refuse_watch "pr checks --watch" ;; esac',
  '    done ;;',
  'esac',
];

/** Refuses `gh run watch` and `gh pr checks --watch`. Reads the `ghSubcommandShimLines` variables. */
export function ghWatchDenyShimLines(): string[] {
  return escapeForHeredoc(GH_WATCH_DENY_SH);
}

/**
 * `_overdeck_gh_is_read`: is this one of the read-only calls the repeat limit
 * covers? A GraphQL call counts only with an inline query that never mentions
 * `mutation`, so a mutation behind a comment or a fragment is not limited.
 */
const GH_IS_READ_SH = [
  '_overdeck_gh_is_read() {',
  '  case "$_overdeck_gh_cmd $_overdeck_gh_sub" in',
  '    "pr view"|"pr checks"|"pr list"|"pr status"|"run list") return 0 ;;',
  '    "run view")',
  '      for _ogr_arg in "$@"; do',
  '        case "$_ogr_arg" in --log|--log=*|--log-failed|--log-failed=*) return 1 ;; esac',
  '      done',
  '      return 0 ;;',
  '    "api graphql"|"api /graphql")',
  '      _ogr_query=0; _ogr_next=0',
  '      for _ogr_arg in "$@"; do',
  '        if [ "$_ogr_next" = 1 ]; then',
  '          _ogr_next=0; _ogr_field="$_ogr_arg"',
  '        else',
  '          case "$_ogr_arg" in',
  '            -f|-F|--field|--raw-field) _ogr_next=1; continue ;;',
  '            -f?*|-F?*) _ogr_field="${_ogr_arg#-?}"; _ogr_field="${_ogr_field#=}" ;;',
  '            --field=*|--raw-field=*) _ogr_field="${_ogr_arg#*=}" ;;',
  '            *) continue ;;',
  '          esac',
  '        fi',
  '        case "$_ogr_field" in',
  '          query=@*|query=*mutation*) return 1 ;;',
  '          query=?*) _ogr_query=1 ;;',
  '        esac',
  '      done',
  '      [ "$_ogr_query" = 1 ] ;;',
  '    "api "*/logs|"api "*/logs[?]*) return 1 ;;',
  '    "api "?*) [ "$(_overdeck_gh_api_method "$@")" = GET ] ;;',
  '    *) return 1 ;;',
  '  esac',
  '}',
];

/**
 * Refuses a read-only call made again within 30 s. `stampDirs` are shell words
 * already quoted for the heredoc, tried in order: the first one that takes the
 * stamp is used. Needs `_overdeck_gh_api_method` (`ghApiMethodShimLines`) and
 * the `ghSubcommandShimLines` variables.
 */
export function ghRepeatLimitShimLines(stampDirs: readonly string[]): string[] {
  return [
    ...escapeForHeredoc([
      ...GH_IS_READ_SH,
      'if [ "$OVERDECK_GH_METERED" != "1" ] && _overdeck_gh_is_read "$@"; then',
      '  _ogr_key="$(printf \'%s\\0\' "$PWD" "$@" | cksum 2>/dev/null | cut -d\' \' -f1)"',
      '  _ogr_now="$(date +%s 2>/dev/null)"',
      // Only plain decimal numbers reach `$(( ))`: dash exits on anything else.
      '  case "$_ogr_key:$_ogr_now" in',
      '    :*|*:|*[!0-9:]*) ;;',
      '    *)',
    ]),
    `      for _ogr_dir in ${stampDirs.join(' ')}; do`,
    ...escapeForHeredoc([
      '        _ogr_last="$(cat "$_ogr_dir/$_ogr_key" 2>/dev/null)"',
      '        case "$_ogr_last" in \'\'|0*|*[!0-9]*) _ogr_last=0 ;; esac',
      '        _ogr_age=$((_ogr_now - _ogr_last))',
      `        if [ "$_ogr_age" -ge 0 ] && [ "$_ogr_age" -lt ${REPEAT_WINDOW_SECONDS} ]; then`,
      `          echo "Overdeck: the same gh read ran less than ${REPEAT_WINDOW_SECONDS} s ago. To wait for a PR, run: pan pr wait <pr> --until checks|review|merged|mergeable. For CI: pan ci wait <branch> --commit <sha>." >&2`,
      '          exit 1',
      '        fi',
      '        [ -d "$_ogr_dir" ] || mkdir -p "$_ogr_dir" 2>/dev/null',
      '        { printf \'%s\\n\' "$_ogr_now" > "$_ogr_dir/$_ogr_key"; } 2>/dev/null && break',
      '      done ;;',
      '  esac',
      'fi',
    ]),
  ];
}

/**
 * Sets `_overdeck_gh_op`, `_overdeck_gh_family` and `_overdeck_gh_bucket` for
 * the ledger line. The family mirrors `familyForGhArgs`
 * (`github-quota/family.ts`). The op is the subcommand pair, or `api`; a token
 * with any other character than a letter, digit, `-` or `_` is dropped, so an
 * argument can never break the JSON line.
 */
const GH_LEDGER_FIELDS_SH = [
  '_overdeck_gh_op="$_overdeck_gh_cmd"',
  'case "$_overdeck_gh_cmd:$_overdeck_gh_sub" in',
  '  api:*|*:) ;;',
  '  *)',
  '    case "$_overdeck_gh_sub" in',
  '      *[!A-Za-z0-9_-]*) ;;',
  '      *) _overdeck_gh_op="$_overdeck_gh_cmd $_overdeck_gh_sub" ;;',
  '    esac ;;',
  'esac',
  'case "$_overdeck_gh_cmd" in *[!A-Za-z0-9_-]*) _overdeck_gh_op="" ;; esac',
  '_overdeck_gh_family=other',
  'case "$_overdeck_gh_cmd" in',
  '  run|workflow) _overdeck_gh_family=actions ;;',
  '  search) _overdeck_gh_family=search ;;',
  '  pr|issue|repo|release) _overdeck_gh_family=graphql ;;',
  '  api)',
  '    _ogf_path="${_overdeck_gh_sub%%[?#]*}"',
  '    case "$_ogf_path" in http://*|https://*) _ogf_path="${_ogf_path#*://}"; _ogf_path="${_ogf_path#*/}" ;; esac',
  '    case "/${_ogf_path#/}" in',
  '      /) ;;',
  '      /graphql) _overdeck_gh_family=graphql ;;',
  '      */actions|*/actions/*) _overdeck_gh_family=actions ;;',
  '      */check-runs|*/check-runs/*|*/check-suites|*/check-suites/*|*/status|*/status/*|*/statuses|*/statuses/*) _overdeck_gh_family=checks ;;',
  '      /search/*) _overdeck_gh_family=search ;;',
  '      *) _overdeck_gh_family=core ;;',
  '    esac ;;',
  'esac',
  'case "$_overdeck_gh_family" in graphql|other) _overdeck_gh_bucket=graphql ;; *) _overdeck_gh_bucket=rest ;; esac',
];

export function ghLedgerFieldsShimLines(): string[] {
  return escapeForHeredoc(GH_LEDGER_FIELDS_SH);
}
