/**
 * PAN-8090: the agent shims refuse `git push` to the agents of a private ticket. Their commits are compared with the
 * ticket before they leave this computer, and only Overdeck's own doors do that (`work/ticket-text-check.ts`).
 *
 * The launcher writes the prefixes of split projects into the shim once, and the shim compares `OVERDECK_ISSUE_ID`, so
 * a member repository of another project is covered too. An operator's conversation has no ticket and is not limited.
 * `OVERDECK_PAN_GIT_OP=1` passes before these lines. Without a split project no line is written.
 *
 * Plain POSIX sh; every `$` in the shim lines is a runtime expansion, escaped for the launcher's unquoted heredoc.
 */
import { projectIssuePrefixes } from './project-tracker-type.js';
import { isSplitProject } from './projects/issues-repo.js';
import { loadProjectsConfigSync, type ProjectsConfig } from './projects.js';

/** The issue prefixes of split projects. Empty when projects.yaml cannot be read: then the shim refuses every push. */
export function splitProjectPrefixes(load: () => ProjectsConfig = loadProjectsConfigSync): string[] {
  try {
    return [...new Set(Object.entries(load().projects ?? {}).flatMap(([key, project]) => (isSplitProject(project) ? projectIssuePrefixes(key, project) : [])))]
      .map((prefix) => prefix.toUpperCase()).filter((prefix) => /^[A-Z0-9_-]+$/.test(prefix));
  } catch {
    return []; // `resolveOperatorPushRepos` answers `all` for the same file.
  }
}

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
