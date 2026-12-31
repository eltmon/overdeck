/**
 * PAN-5698: the agent shims' refusals of destructive operations. The branch
 * check (PAN-4337) guards *where* an agent pushes from; these guard *what* it
 * does. They live beside `launcher-git-guard.ts`, which splices them into the
 * agent `git` and `gh` shims.
 *
 * `git push` (agent shim, default mode). Refused:
 *   - `--force`/`-f` (also inside a short cluster such as `-fu`) and a `+`
 *     refspec;
 *   - `--force-with-lease` unless every destination is the target worktree's
 *     current branch and that branch is not the default branch: `pan done`
 *     pushes rewritten branch history that way (`rebase-helper.ts`) from the
 *     agent's own pane (`pan sync-main` pushes from the dashboard server);
 *   - a destination that is the remote's default branch, read locally from
 *     `refs/remotes/<remote>/HEAD` (then `origin/HEAD`); when neither is set,
 *     both `main` and `master` count as the default branch;
 *   - remote deletes: `--delete`/`-d` and `:<dst>`; and `--mirror`, `--prune`,
 *     `--all`/`--branches`, wildcard refspecs, and `push.default=matching`,
 *     which can delete or update the default branch;
 *   - a branch pushed without `:<dst>` (or no refspec, which pushes the
 *     current branch) that is the default branch, or that git maps to it
 *     through `push.default=upstream` (its upstream branch) or a
 *     `remote.<name>.push` refspec;
 *   - any option not on an exact list: git accepts unique prefixes of long
 *     options (`--forc`, `--del`), so only exact tokens are trusted.
 * `-c` overrides of `remote.*`, `push.*` and `branch.*` are refused on a push,
 * since they change what an implicit push targets.
 *
 * `gh` (agent shim, every role except `ship`, the merge-specialist identity;
 * there is no release role): `gh pr merge`, `gh release <anything>`,
 * `gh repo delete`, `gh api` with an effective method of DELETE, and the `gh
 * api` calls that do the same (PAN-6861): a REST merge (`pulls/<n>/merge`,
 * `merges`) or release write, and a GraphQL merge mutation, inline or in a file.
 *
 * Both are PATH shims, not a sandbox: an absolute `/usr/bin/git` or
 * `/usr/bin/gh`, `OVERDECK_PAN_GIT_OP=1`, and `GIT_DIR`/`--git-dir` bypass them.
 * Overdeck's own merge and rebase pushes run in the dashboard server, outside
 * any agent shim. Plain POSIX sh that Bash 3.2 can run too (macOS, PAN-8210,
 * docs/agent-fleets/fixgh.md); every `$` is a runtime expansion, escaped by the
 * line builders for the launcher's unquoted heredoc.
 */

const PUSH_GUARD_SH = [
  '_overdeck_push_refuse() {',
  '  echo "Overdeck refused git push: $1 Agents may push only their own branch: never --force, never a remote delete, never the default branch. If this push is needed, stop and ask the operator." >&2',
  '  exit 1',
  '}',
  // Resolve, once, the current branch, the remote and its default branch.
  '_overdeck_push_resolve() {',
  '  [ "$_op_resolved" = 1 ] && return 0',
  '  _op_resolved=1',
  '  _op_cur="$("$_OVERDECK_REAL_GIT" -C "$_overdeck_git_target" branch --show-current 2>/dev/null)"',
  '  _op_remote="${_op_repo:-$_op_repo_opt}"',
  '  if [ -z "$_op_remote" ] && [ -n "$_op_cur" ]; then',
  '    for _op_key in "branch.$_op_cur.pushRemote" remote.pushDefault "branch.$_op_cur.remote"; do',
  '      _op_remote="$("$_OVERDECK_REAL_GIT" -C "$_overdeck_git_target" config --get "$_op_key" 2>/dev/null)"',
  '      [ -n "$_op_remote" ] && break',
  '    done',
  '  fi',
  '  [ -n "$_op_remote" ] || _op_remote=origin',
  '  _op_default=""',
  '  for _op_r in "$_op_remote" origin; do',
  '    _op_default="$("$_OVERDECK_REAL_GIT" -C "$_overdeck_git_target" symbolic-ref --quiet --short "refs/remotes/$_op_r/HEAD" 2>/dev/null)"',
  '    _op_default="${_op_default#"$_op_r"/}"',
  '    [ -n "$_op_default" ] && break',
  '  done',
  '  _op_protected="${_op_default:-main master}"',
  '}',
  // Check one destination: never the default branch; for a lease, only the current branch.
  '_overdeck_push_dst() {',
  // git resolves an unqualified heads/<name> to refs/heads/<name> too.
  '  _op_d="${1#refs/}"',
  '  _op_d="${_op_d#heads/}"',
  '  case "$_op_d" in',
  '    ""|HEAD|@) _overdeck_push_refuse "cannot tell which remote branch \'$1\' updates; name the branch explicitly." ;;',
  '  esac',
  '  for _op_p in $_op_protected; do',
  '    [ "$_op_d" = "$_op_p" ] && _overdeck_push_refuse "$_op_d is the default branch of $_op_remote."',
  '  done',
  '  [ "$_op_d" = "$_op_cur" ] || _op_lease_ok=0',
  '}',
  '_overdeck_push_spec() {',
  '  case "$1" in',
  '    +*) _overdeck_push_refuse "the + in \'$1\' forces the update." ;;',
  '    *"*"*) _overdeck_push_refuse "the wildcard refspec \'$1\' can update the default branch." ;;',
  '    :*) _overdeck_push_refuse "\'$1\' deletes a remote branch." ;;',
  '  esac',
  '  _overdeck_push_resolve',
  '  case "$1" in',
  '    *:*) _op_src="${1%%:*}"; _op_dst="${1#*:}" ;;',
  '    *) _op_src="$1"; _op_dst="" ;;',
  '  esac',
  '  if [ -n "$_op_dst" ]; then _overdeck_push_dst "$_op_dst"; return 0; fi',
  '  case "$_op_src" in HEAD|@) _op_b="$_op_cur" ;; *) _op_b="${_op_src#refs/heads/}" ;; esac',
  '  _overdeck_push_dst "$_op_b"',
  // Without a colon git maps the branch through push.default=upstream (its
  // upstream branch) and through remote.<name>.push, so check those targets too.
  '  case "$("$_OVERDECK_REAL_GIT" -C "$_overdeck_git_target" config --get push.default 2>/dev/null)" in',
  '    upstream|tracking)',
  '      _op_up="$("$_OVERDECK_REAL_GIT" -C "$_overdeck_git_target" config --get "branch.$_op_b.merge" 2>/dev/null)"',
  '      [ -n "$_op_up" ] && _overdeck_push_dst "$_op_up" ;;',
  '  esac',
  '  _op_map="$("$_OVERDECK_REAL_GIT" -C "$_overdeck_git_target" config --get-all "remote.$_op_remote.push" 2>/dev/null)"',
  '  for _op_c in $_op_map; do',
  '    case "$_op_c" in',
  '      *:*) _overdeck_push_spec "$_op_c" ;;',
  '      *) _overdeck_push_refuse "remote.$_op_remote.push maps \'$_op_c\' without a destination; name the destination branch." ;;',
  '    esac',
  '  done',
  '}',
  '_overdeck_push_check() {',
  '  set -f',
  '  _op_resolved=0; _op_force=0; _op_lease=0; _op_lease_ok=1',
  '  _op_repo=""; _op_repo_opt=""; _op_pos=0; _op_value=""; _op_dashdash=0',
  // Skip git's global options up to the push subcommand.
  '  while [ "$#" -gt 0 ]; do',
  '    case "$1" in',
  '      -c|--config-env)',
  '        shift',
  '        [ "$#" -gt 0 ] || break',
  '        _op_cfg="$1"; shift ;;',
  '      -c?*) _op_cfg="${1#-c}"; shift ;;',
  '      --config-env=*) _op_cfg="${1#--config-env=}"; shift ;;',
  '      -C|--git-dir|--work-tree|--namespace|--super-prefix|--attr-source) shift; [ "$#" -gt 0 ] && shift; continue ;;',
  '      --) shift; break ;;',
  '      -*) shift; continue ;;',
  '      *) break ;;',
  '    esac',
  '    case "$(printf \'%s\' "$_op_cfg" | tr \'[:upper:]\' \'[:lower:]\')" in',
  '      remote.*|push.*|branch.*) _overdeck_push_refuse "-c $_op_cfg changes what the push updates." ;;',
  '    esac',
  '  done',
  '  [ "$#" -gt 0 ] && shift',
  '  for _op_arg in "$@"; do',
  '    if [ -n "$_op_value" ]; then',
  '      [ "$_op_value" = repo ] && _op_repo_opt="$_op_arg"',
  '      _op_value=""',
  '      continue',
  '    fi',
  '    if [ "$_op_dashdash" = 0 ]; then',
  '      case "$_op_arg" in',
  '        --) _op_dashdash=1; continue ;;',
  '        --force) _op_force=1; continue ;;',
  '        --force-with-lease|--force-with-lease=*) _op_lease=1; continue ;;',
  '        --delete) _overdeck_push_refuse "--delete removes a remote branch." ;;',
  '        --mirror) _overdeck_push_refuse "--mirror force-updates and deletes remote refs." ;;',
  '        --prune) _overdeck_push_refuse "--prune deletes remote branches." ;;',
  '        --all|--branches) _overdeck_push_refuse "$_op_arg pushes every local branch, the default branch included." ;;',
  '        --repo) _op_value=repo; continue ;;',
  '        --repo=*) _op_repo_opt="${_op_arg#--repo=}"; continue ;;',
  '        --receive-pack|--exec|--push-option|--recurse-submodules) _op_value=skip; continue ;;',
  '        --receive-pack=*|--exec=*|--push-option=*|--recurse-submodules=*|--signed=*) continue ;;',
  '        --verbose|--quiet|--set-upstream|--dry-run|--porcelain|--progress|--no-progress|--atomic|--no-atomic|--thin|--no-thin|--verify|--no-verify|--follow-tags|--no-follow-tags|--tags|--signed|--no-signed|--no-recurse-submodules|--ipv4|--ipv6|--force-if-includes|--no-force-if-includes|--no-force-with-lease) continue ;;',
  '        --*) _overdeck_push_refuse "it does not accept the option \'$_op_arg\' (spell push options out in full)." ;;',
  '        -?*)',
  '          _op_flags="${_op_arg#-}"',
  '          while [ -n "$_op_flags" ]; do',
  '            _op_rest="${_op_flags#?}"',
  '            _op_flag="${_op_flags%"$_op_rest"}"',
  '            case "$_op_flag" in',
  '              f) _op_force=1 ;;',
  '              d) _overdeck_push_refuse "-d removes a remote branch." ;;',
  '              o) [ -n "$_op_rest" ] || _op_value=skip; break ;;',
  '              v|q|u|n|4|6) ;;',
  '              *) _overdeck_push_refuse "it does not accept the option \'-$_op_flag\'." ;;',
  '            esac',
  '            _op_flags="$_op_rest"',
  '          done',
  '          continue ;;',
  '      esac',
  '    fi',
  '    _op_pos=$((_op_pos + 1))',
  // The first plain word is the repository; every later one is a refspec.
  '    if [ "$_op_pos" = 1 ]; then _op_repo="$_op_arg"; else _overdeck_push_spec "$_op_arg"; fi',
  '  done',
  '  [ "$_op_force" = 1 ] && _overdeck_push_refuse "--force can overwrite remote history."',
  // No refspec: git pushes the current branch (per push.default) or the
  // remote.<name>.push refspecs, which checking HEAD covers.
  '  if [ "$_op_pos" -le 1 ]; then',
  '    case "$("$_OVERDECK_REAL_GIT" -C "$_overdeck_git_target" config --get push.default 2>/dev/null)" in',
  '      matching) _overdeck_push_refuse "push.default=matching pushes every matching branch, the default branch included; name the branch to push." ;;',
  '    esac',
  '    _overdeck_push_spec HEAD',
  '  fi',
  '  if [ "$_op_lease" = 1 ] && [ "$_op_lease_ok" != 1 ]; then',
  '    _overdeck_push_refuse "--force-with-lease is allowed only to this worktree\'s own branch ($_op_cur)."',
  '  fi',
  '  set +f',
  '}',
];

/** The push guard's functions, escaped for the launcher's unquoted heredoc. */
export function pushGuardShimLines(): string[] {
  return PUSH_GUARD_SH.map((line) => line.replace(/\$/g, '\\$'));
}

/**
 * `gh api`'s effective method, upper-cased: the last `-X`/`--method` value
 * (`-XDELETE`, `-X=DELETE`, `--method=DELETE` and, behind the boolean `-i`,
 * `-iXDELETE` too), else POST when a field or `--input` is given, else GET.
 * Another flag's value is skipped, so `-q -XGET` is not a method (PAN-6861).
 * Shared by the grant-label deny, the destructive deny and the repeat limit.
 */
const GH_API_METHOD_SH = [
  '_overdeck_gh_api_method() {',
  '  _ogm_method=""; _ogm_fields=0; _ogm_next=""',
  '  for _ogm_arg in "$@"; do',
  '    case "$_ogm_next" in',
  '      method) _ogm_next=""; _ogm_method="$_ogm_arg"; continue ;;',
  '      value) _ogm_next=""; continue ;;',
  '    esac',
  '    while :; do case "$_ogm_arg" in -i?*) _ogm_arg="-${_ogm_arg#-i}" ;; *) break ;; esac; done',
  '    case "$_ogm_arg" in',
  '      -X|--method) _ogm_next=method ;;',
  '      --method=*) _ogm_method="${_ogm_arg#--method=}" ;;',
  '      -X?*) _ogm_method="${_ogm_arg#-X}"; _ogm_method="${_ogm_method#=}" ;;',
  '      -f|-F|--field|--raw-field|--input) _ogm_fields=1; _ogm_next=value ;;',
  '      -f?*|-F?*|--field=*|--raw-field=*|--input=*) _ogm_fields=1 ;;',
  '      -H|--header|-q|--jq|-t|--template|--cache|-p|--preview|--hostname) _ogm_next=value ;;',
  '    esac',
  '  done',
  '  if [ -z "$_ogm_method" ]; then',
  '    if [ "$_ogm_fields" = 1 ]; then _ogm_method=POST; else _ogm_method=GET; fi',
  '  fi',
  '  printf \'%s\' "$_ogm_method" | tr \'[:lower:]\' \'[:upper:]\'',
  '}',
  // The endpoint as `/path/`, lower-cased, without its query string or fragment.
  '_overdeck_gh_api_path() {',
  '  printf \'/%s/\' "${_overdeck_gh_sub%%[?#]*}" | tr \'[:upper:]\' \'[:lower:]\'',
  '}',
  // One argument as a plain `key=value` field, whatever flag spelling carries it
  // (`-f=k=v`, `-fk=v`, `-ifk=v`, `--field=k=v`). Every check of a field's name
  // goes through this.
  '_overdeck_gh_api_field() {',
  '  _ogv_arg="$1"',
  '  while :; do case "$_ogv_arg" in -i?*) _ogv_arg="-${_ogv_arg#-i}" ;; *) break ;; esac; done',
  '  case "$_ogv_arg" in',
  '    --field=*|--raw-field=*|-f=*|-F=*) _ogv_arg="${_ogv_arg#*=}" ;;',
  '    -f?*|-F?*) _ogv_arg="${_ogv_arg#-?}" ;;',
  '  esac',
  '  printf \'%s\\n\' "$_ogv_arg"',
  '}',
  // The text of every file the call sends as its body, its GraphQL query or a
  // label; a label file holds the bare name, so it is printed in quotes like a
  // JSON string. Anything but a regular file (stdin, a pipe, a missing file)
  // cannot be read without taking it from gh, so it prints a marker instead.
  '_overdeck_gh_api_files() {',
  '  _ogb_next=0',
  '  for _ogb_arg in "$@"; do',
  '    _ogb_file=""; _ogb_label=0',
  '    if [ "$_ogb_next" = 1 ]; then',
  '      _ogb_next=0; _ogb_file="$_ogb_arg"',
  '    else',
  '      case "$_ogb_arg" in',
  '        --input) _ogb_next=1; continue ;;',
  '        --input=*) _ogb_file="${_ogb_arg#--input=}" ;;',
  '        *=@*)',
  '          _ogb_arg="$(_overdeck_gh_api_field "$_ogb_arg")"',
  '          case "${_ogb_arg%%=*}" in query) ;; *labels*|new_name) _ogb_label=1 ;; *) continue ;; esac',
  '          case "${_ogb_arg#*=}" in @*) _ogb_file="${_ogb_arg#*=@}" ;; *) continue ;; esac ;;',
  '        *) continue ;;',
  '      esac',
  '    fi',
  '    if [ "$_ogb_file" != - ] && [ -f "$_ogb_file" ] && [ -r "$_ogb_file" ]; then',
  '      if [ "$_ogb_label" = 1 ]; then',
  '        printf \'"%s"\\n\' "$(tr -d \'[:space:]\' < "$_ogb_file")"',
  '      else',
  '        cat -- "$_ogb_file"',
  '      fi',
  '    else',
  '      echo "overdeck-unreadable-body"',
  '    fi',
  '  done',
  '}',
  // The query of a GraphQL call, the names of its other fields and the text of
  // its files. A field's value is left out: a comment may mention a mutation.
  '_overdeck_gh_api_query() {',
  '  for _ogq_arg in "$@"; do',
  '    _ogq_arg="$(_overdeck_gh_api_field "$_ogq_arg")"',
  '    case "${_ogq_arg%%=*}" in',
  '      query) printf \'%s\\n\' "$_ogq_arg" ;;',
  '      *) printf \'%s\\n\' "${_ogq_arg%%=*}" ;;',
  '    esac',
  '  done',
  '  _overdeck_gh_api_files "$@"',
  '}',
];

/** `_overdeck_gh_api_method` and its path and file readers, escaped for the launcher's unquoted heredoc. */
export function ghApiMethodShimLines(): string[] {
  return GH_API_METHOD_SH.map((line) => line.replace(/\$/g, '\\$'));
}

const GH_DESTRUCTIVE_DENY_SH = [
  '_overdeck_gh_refuse_op() {',
  '  echo "Overdeck refused gh $1: only the operator and the merge role may $2. Ask the operator instead." >&2',
  '  exit 1',
  '}',
  'case "$_overdeck_gh_cmd:$_overdeck_gh_sub" in',
  '  release:*) _overdeck_gh_refuse_op release "publish, edit or delete releases" ;;',
  '  pr:merge) _overdeck_gh_refuse_op "pr merge" "merge pull requests" ;;',
  '  repo:delete) _overdeck_gh_refuse_op "repo delete" "delete repositories" ;;',
  '  api:*)',
  '    _ogd_method="$(_overdeck_gh_api_method "$@")"',
  '    [ "$_ogd_method" = DELETE ] && _overdeck_gh_refuse_op "api DELETE" "send DELETE requests to the GitHub API"',
  '    if [ "$_ogd_method" != GET ]; then',
  '      case "$(_overdeck_gh_api_path)" in',
  '        */graphql/)',
  '          case "$(_overdeck_gh_api_query "$@")" in',
  '            *mergePullRequest*|*enablePullRequestAutoMerge*|*enqueuePullRequest*|*mergeBranch*)',
  '              _overdeck_gh_refuse_op "api graphql" "merge pull requests" ;;',
  '          esac ;;',
  // A file path or ref name may contain any of the words below.
  '        */contents/*|*/git/*) ;;',
  '        */pulls/*/merge/*|*/merges/) _overdeck_gh_refuse_op "api merge" "merge pull requests" ;;',
  '        */repos/*/*/releases/*|*/repositories/*/releases/*) _overdeck_gh_refuse_op "api releases" "publish, edit or delete releases" ;;',
  '      esac',
  '    fi ;;',
  'esac',
];

/** The destructive `gh` deny, escaped for the launcher's unquoted heredoc. */
export function ghDestructiveDenyShimLines(): string[] {
  return GH_DESTRUCTIVE_DENY_SH.map((line) => line.replace(/\$/g, '\\$'));
}

/**
 * PAN-6861: a `gh` alias can stand for any command, so a shim that refuses
 * commands refuses aliases too and asks for the command itself. `gh` ships with
 * `co: pr checkout`, which stays usable. An alias may be nested (`pr mg`), and
 * `gh alias list` prints YAML, so quotes are dropped and spaces collapsed before
 * the names are compared. The list is a local read; `gh api` skips it, because
 * an alias can never take the name of a built-in command.
 *
 * PAN-8210: the matching is a function, never inline in `$( )`. The Bash 3.2 that
 * is `/bin/sh` on macOS ends a command substitution at the first unbalanced `)`,
 * so a `case` pattern in there is a syntax error when the line runs. `bash -n`
 * does not report it, and the check then lets every alias through.
 */
const GH_ALIAS_DENY_SH = [
  '_overdeck_gh_alias_hit() {',
  '  GH_NO_UPDATE_NOTIFIER=1 "$_OVERDECK_REAL_GH" alias list </dev/null 2>/dev/null | tr -d \'\\042\\047\\134\' | while IFS= read -r _oga_line; do',
  '    case "$_oga_line" in "co: pr checkout"|" "*) continue ;; esac',
  '    set -f; set -- ${_oga_line%%:*}',
  '    case "$*" in',
  '      "$_overdeck_gh_cmd"|"$_overdeck_gh_cmd $_overdeck_gh_sub"|"$_overdeck_gh_cmd $_overdeck_gh_sub "*) printf \'%s\' "$*"; break ;;',
  '    esac',
  '  done',
  '}',
  "if [ -n \"$_overdeck_gh_cmd\" ] && [ \"$_overdeck_gh_cmd\" != api ]; then",
  '  _oga_hit="$(_overdeck_gh_alias_hit)"',
  '  if [ -n "$_oga_hit" ]; then',
  '    echo "Overdeck refused gh: \'$_oga_hit\' is a gh alias, and an alias can hide a command agents may not run. Run the command it stands for (see: gh alias list)." >&2',
  '    exit 1',
  '  fi',
  'fi',
];

/** The alias deny, escaped for the launcher's unquoted heredoc. Needs `_OVERDECK_REAL_GH`. */
export function ghAliasDenyShimLines(): string[] {
  return GH_ALIAS_DENY_SH.map((line) => line.replace(/\$/g, '\\$'));
}
