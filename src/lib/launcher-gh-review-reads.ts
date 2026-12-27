/**
 * PAN-7309, PAN-7342: a reviewer's or tester's `gh` shim refuses reads that
 * return comments, reviews, discussions or issue text, and names
 * `pan review discussion`, which shows the same text filtered by account
 * (`cloister/github-discussion.ts`). On a public repository anyone can write
 * there, and the verdict of either role decides what merges.
 *
 * Issue text is refused whoever wrote it: the shim cannot tell the author
 * without a request of its own. Titles, and the text of a pull request itself
 * (`--json body`), pass. A query or body the shim cannot read is refused.
 *
 * `OVERDECK_GH_METERED=1` passes, because `pan admin specialists done review`
 * runs in the reviewer's shell and reads the pull request's comments through
 * this shim. Like the other shims this stops an honest agent, not a determined
 * one: `/usr/bin/gh` or `curl` never reach it (docs/AGENT-ISOLATION.md).
 *
 * The refusal goes to stdout too. Reviewers send stderr to `/dev/null`, and an
 * empty answer would read as "there are no comments".
 *
 * Plain POSIX sh; needs the `ghSubcommandShimLines` variables and the readers
 * of `ghApiMethodShimLines`.
 */
const GH_REVIEW_READS_SH = [
  '_overdeck_gh_refuse_text() {',
  '  echo "Overdeck does not show a reviewer or a tester GitHub comments, reviews, discussions or issue text through gh: anyone can write them. Run: pan review discussion <number>   (an issue or a pull request; --repo <owner/name> for another repository). It shows the text of the accounts Overdeck trusts and says how much it left out. It does not read GitHub Discussions. For other fields, ask gh for them by name, without body, comments and reviews: gh pr view <number> --json headRefOid,mergeable"',
  '  echo "Overdeck refused this gh read. Its output says what to run instead." >&2',
  '  exit 1',
  '}',
  // Every field any `--json` names, as `,a,b,`; empty without the flag.
  '_overdeck_gh_json_fields() {',
  '  _ogj_next=0',
  '  for _ogj_arg in "$@"; do',
  '    if [ "$_ogj_next" = 1 ]; then _ogj_next=0; printf \',%s,\' "$_ogj_arg"; continue; fi',
  '    case "$_ogj_arg" in --json) _ogj_next=1 ;; --json=*) printf \',%s,\' "${_ogj_arg#--json=}" ;; esac',
  "  done | tr -d '\\042 '",
  '}',
  '_overdeck_gh_check_review_read() {',
  '  _ogt_comments=0; _ogt_page=1',
  '  for _ogt_arg in "$@"; do',
  '    case "$_ogt_arg" in',
  '      --help|-h) return 0 ;;',
  '      --comments|--comments=*|-c*|-wc*) _ogt_comments=1 ;;',
  '      --web|-w) _ogt_page=0 ;;',
  '    esac',
  '  done',
  '  case "$_overdeck_gh_cmd:$_overdeck_gh_sub" in',
  '    status:*|project:item-list|discussion:view|discussion:list|discussion:ls) _overdeck_gh_refuse_text ;;',
  '    pr:view|pr:list|pr:ls|pr:status|issue:view|issue:list|issue:ls|issue:status|search:*)',
  '      _ogt_fields="$(_overdeck_gh_json_fields "$@")"',
  '      case "$_overdeck_gh_sub:$_ogt_comments" in view:1) _overdeck_gh_refuse_text ;; esac',
  '      case "$_ogt_fields" in *,comments,*|*,reviews,*|*,latestReviews,*) _overdeck_gh_refuse_text ;; esac',
  '      case "$_overdeck_gh_cmd:$_ogt_fields" in issue:*,body,*|search:*,body,*) _overdeck_gh_refuse_text ;; esac',
  // Without `--json` the page is the text; in a terminal `gh pr view` adds the newest comment.
  '      case "$_overdeck_gh_sub:$_ogt_page:$_ogt_fields" in view:1:) _overdeck_gh_refuse_text ;; esac ;;',
  '    api:*)',
  '      _ogt_path="$(_overdeck_gh_api_path)"',
  '      case "$_ogt_path" in',
  '        */graphql/)',
  // GitHub names every text field `body…`; a count of comments has none.
  '          case "$(_overdeck_gh_api_query "$@")" in',
  '            *overdeck-unreadable-body*) _overdeck_gh_refuse_text ;;',
  '            *mutation*) ;;',
  '            *body*) _overdeck_gh_refuse_text ;;',
  '          esac',
  '          return 0 ;;',
  '      esac',
  '      [ "$(_overdeck_gh_api_method "$@")" = GET ] || return 0',
  '      case "$_ogt_path" in',
  // A file path or ref name may contain any of the words below.
  '        */repos/*/*/contents/*|*/repos/*/*/git/*|*/repos/*/*/compare/*|*/repos/*/*/branches/*|*/repos/*/*/actions/*) ;;',
  '        */comments/*|*/reviews/*|*/timeline/*|*/discussions/*) _overdeck_gh_refuse_text ;;',
  '        */issues/[0-9]*/labels/*|*/issues/[0-9]*/assignees/*|*/issues/[0-9]*/events/*|*/issues/[0-9]*/reactions/*) ;;',
  '        */issues/*|*/events/*) _overdeck_gh_refuse_text ;;',
  '      esac ;;',
  '  esac',
  '}',
  'if [ "$OVERDECK_GH_METERED" != "1" ]; then _overdeck_gh_check_review_read "$@"; fi',
];

/** The text refusal, escaped for the launcher's unquoted heredoc. */
export function ghReviewReadsShimLines(): string[] {
  return GH_REVIEW_READS_SH.map((line) => line.replace(/[\\$]/g, '\\$&'));
}
