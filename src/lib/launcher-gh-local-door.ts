/**
 * PAN-7439: an agent's `gh` reads go through the dashboard server, over its one connection to GitHub.
 *
 * The shim runs the real `gh` with a configuration of its own, whose `http_unix_socket` is the server's socket. So the
 * output, `--jq` and the exit codes are those of `gh`. The token is made up: it names the agent, and says `fresh` for 15
 * minutes after a write or a push of this agent. The server uses the login of the `gh` user.
 *
 * Without the socket, for a write, or when a condition does not hold, `gh` runs as before. That is also what happens when
 * the server cannot answer: both outputs go to files first, so nothing of a failed try is seen.
 *
 * Plain POSIX sh, escaped for the unquoted heredoc of the launcher, like its neighbours.
 */
import { join } from 'node:path';

import { AGENT_ID, ASK_DIRECTLY, askedAgeFile, gitHubSocketPath } from './github-quota/local-door-protocol.js';

/** A push can run for minutes, and until GitHub knows of it, the old checks look green. */
const FRESH_MINUTES = 15;

const quote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;
const escaped = (line: string): string => line.replace(/\$/g, '\\$');
const inShim = (path: string): string => quote(path).replace(/[\\$`]/g, '\\$&');

const lastWrite = (guardDir: string): string => join(guardDir, 'last-write');
const configDir = (guardDir: string): string => join(guardDir, 'gh-config');

/** For the launcher itself: the configuration of `gh`, and no left-over files. */
export function ghLocalDoorLauncherLines(guardDir: string): string[] {
  const socket = gitHubSocketPath();
  if (socket === null) return [];
  return [
    `mkdir -p ${quote(configDir(guardDir))}`,
    `printf '%s\\n' 'version: "1"' ${quote(`http_unix_socket: ${JSON.stringify(socket)}`)} > ${quote(join(configDir(guardDir), 'config.yml'))}`,
    `rm -f ${quote(guardDir)}/gh-out.*`,
  ];
}

/** The start of a `git` shim. Too many words count as a push rather than too few: it only makes the next reads fresh. */
export function gitPushMarkShimLines(guardDir: string): string[] {
  return [`case " \\$* " in *" push "*) touch ${inShim(lastWrite(guardDir))} 2>/dev/null ;; esac`];
}

const IS_SERVED_SH = [
  // `--web` opens a browser, and what comes from stdin can be read only once: a second try would miss it.
  '_overdeck_gh_is_served() {',
  '  for _ogd_arg in "$@"; do case "$_ogd_arg" in --web|--web=*|-w|--input|--input=*|*=@-) return 1 ;; esac; done',
  '  case "$_overdeck_gh_cmd $_overdeck_gh_sub" in',
  '    "issue view"|"issue list"|"repo view"|"release view"|"release list"|"label list") return 0 ;;',
  '  esac',
  '  _overdeck_gh_is_read "$@"',
  '}',
];

/** Needs `_overdeck_gh_is_read` and the variables of `ghSubcommandShimLines`. */
export function ghLocalDoorShimLines(owner: string, guardDir: string): string[] {
  const socket = gitHubSocketPath();
  const mark = inShim(lastWrite(guardDir));
  const markWrite = [
    ...IS_SERVED_SH.map(escaped),
    '_ogd_use=1',
    `_overdeck_gh_is_served "\\$@" || { _ogd_use=0; [ "\\$_overdeck_gh_cmd \\$_overdeck_gh_sub" = "run view" ] || touch ${mark} 2>/dev/null; }`,
  ];
  if (socket === null || !AGENT_ID.test(owner)) return markWrite;
  const out = `${inShim(guardDir)}/gh-out.XXXXXX`;
  const age = inShim(askedAgeFile(owner));
  return [
    ...markWrite,
    ...[
      // They act as somebody else or ask another host; `GH_DEBUG` shows what `gh` sends.
      '[ -z "$GH_TOKEN$GITHUB_TOKEN$GH_HOST$GH_REPO$GH_CONFIG_DIR$GH_DEBUG$GH_ENTERPRISE_TOKEN$GITHUB_ENTERPRISE_TOKEN" ] || _ogd_use=0',
      '[ "$OVERDECK_GH_METERED" != "1" ] && [ ! -t 1 ] || _ogd_use=0',
    ].map(escaped),
    `if [ "\\$_ogd_use" = 1 ] && [ -S ${inShim(socket)} ] && _ogd_out="\\$(mktemp ${out} 2>/dev/null)" && _ogd_err="\\$(mktemp ${out} 2>/dev/null)"; then`,
    '  _ogd_mode=kept',
    `  [ -e ${mark} ] && [ -z "\\$(find ${mark} -mmin +${FRESH_MINUTES} 2>/dev/null)" ] && _ogd_mode=fresh`,
    `  rm -f ${age} 2>/dev/null`,
    `  GH_CONFIG_DIR=${inShim(configDir(guardDir))} GH_NO_UPDATE_NOTIFIER=1 GH_TOKEN="overdeck.${owner}.\\$_ogd_mode" "\\$_OVERDECK_REAL_GH" "\\$@" > "\\$_ogd_out" 2> "\\$_ogd_err"`,
    '  _ogd_code=\\$?',
    // The last ones: a login or a host that only the person's own configuration knows.
    `  if [ "\\$_ogd_code" -eq 0 ] || ! grep -qE '${ASK_DIRECTLY}|dial unix|read unix|write unix|unexpected EOF|https://api[.]github[.]com/[^ ]*: EOF|known GitHub host|gh auth login' "\\$_ogd_err" 2>/dev/null; then`,
    '    cat "\\$_ogd_out"',
    '    cat "\\$_ogd_err" >&2',
    `    _ogd_age="\\$(cat ${age} 2>/dev/null)"`,
    `    case "\\$_ogd_age" in ''|*[!0-9]*) ;; *) echo "Overdeck: GitHub answered this \\$_ogd_age s ago." >&2 ;; esac`,
    `    rm -f "\\$_ogd_out" "\\$_ogd_err" ${age} 2>/dev/null`,
    '    exit "\\$_ogd_code"',
    '  fi',
    '  rm -f "\\$_ogd_out" "\\$_ogd_err"',
    'fi',
  ];
}
