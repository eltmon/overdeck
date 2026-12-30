/**
 * Tracker issue references (PAN-4714, PAN-8088): parse the address of an issue page
 * (GitHub `/issues/<n>`, Linear `/issue/<KEY-n>`, Jira `<site>/browse/<KEY-n>`) and
 * resolve it to the Overdeck issue ID of a registered project, so the dashboard can
 * open that issue's drawer instead of the tracker. The address of a comment is not
 * an issue address: the drawer cannot show the comment. Resolution reads the project
 * registry (`/api/registered-projects`); there is no prefix table here.
 */

export type TrackerIssueUrlRef =
  | { readonly tracker: 'github'; readonly repository: string; readonly number: number }
  | { readonly tracker: 'linear'; readonly identifier: string }
  | { readonly tracker: 'jira'; readonly site: string; readonly identifier: string };

/** The references a chat message can name: Jira is read only from the address of a link. */
export type TrackerIssueMention = Exclude<TrackerIssueUrlRef, { readonly tracker: 'jira' }>;

/** The `/api/registered-projects` fields resolution reads. `linearTeam` is the issue prefix. */
export interface TrackerIssueProject {
  readonly key?: string | null;
  readonly linearTeam?: string | null;
  readonly issuePrefixes?: readonly string[] | null;
  readonly githubRepo?: string | null;
  /** The tickets, when they are not in `githubRepo` (PAN-8020). `''` matches nothing: the setting is wrong. */
  readonly issuesRepo?: string | null;
  readonly tracker?: string | null;
  /** Where Overdeck reads the issues; an older server does not send it, then `tracker` counts. */
  readonly issueTracker?: string | null;
  readonly jiraSite?: string | null;
}

const GITHUB_ISSUE = /^(?:https?:\/\/)?github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)\/?(?:\?[^#]*)?(#.*)?$/i;
const LINEAR_ISSUE = /^(?:https?:\/\/)?linear\.app\/[\w.-]+\/issue\/([A-Za-z][A-Za-z0-9]*-\d+)(?:\/[^?#]*)?(?:\?[^#]*)?(#.*)?$/i;
const JIRA_BROWSE_PATH = /^(.*)\/browse\/([A-Za-z][A-Za-z0-9_]*-\d+)\/?$/;

/** A Jira site as origin plus path without a last slash, so two spellings compare; null when it does not parse. */
function jiraSiteKey(site: string): string | null {
  try {
    const url = new URL(site);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin + url.pathname.replace(/\/+$/, '') : null;
  } catch {
    return null;
  }
}

/** What an address names, and whether it points at one comment of that issue. */
function readIssueAddress(input: string): { ref: TrackerIssueUrlRef; comment: boolean } | null {
  const text = input.trim();
  const comment = (fragment: string | undefined) => (fragment?.length ?? 0) > 1;
  const github = GITHUB_ISSUE.exec(text);
  if (github) {
    const number = Number(github[2]);
    if (!Number.isSafeInteger(number) || number <= 0) return null;
    return { ref: { tracker: 'github', repository: github[1]!.toLowerCase().replace(/\.git$/, ''), number }, comment: comment(github[3]) };
  }
  const linear = LINEAR_ISSUE.exec(text);
  if (linear) return { ref: { tracker: 'linear', identifier: linear[1]!.toUpperCase() }, comment: comment(linear[2]) };
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  const jira = url.protocol === 'http:' || url.protocol === 'https:' ? JIRA_BROWSE_PATH.exec(url.pathname) : null;
  if (!jira) return null;
  return {
    ref: { tracker: 'jira', site: url.origin + jira[1]!.replace(/\/+$/, ''), identifier: jira[2]!.toUpperCase() },
    comment: comment(url.hash) || url.searchParams.has('focusedCommentId') || url.searchParams.has('focusedId'),
  };
}

/** The issue whose page this address is; null for every other address, also for a comment on an issue. */
export function parseTrackerIssueUrl(input: string): TrackerIssueUrlRef | null {
  const address = readIssueAddress(input);
  return address && !address.comment ? address.ref : null;
}

/**
 * The issue a chat message speaks of with this link: GitHub or Linear, also by the address of one of its
 * comments. A Linear key with a digit is not read: the chat readers claim an issue through `parseIssueId`,
 * which knows letters only, and would refuse the whole request.
 */
export function parseTrackerIssueMention(input: string): TrackerIssueMention | null {
  const ref = readIssueAddress(input)?.ref;
  if (!ref || ref.tracker === 'jira') return null;
  return ref.tracker === 'linear' && !/^[A-Z]+-\d+$/.test(ref.identifier) ? null : ref;
}

/**
 * The ID of the issue in a registered project. `homeOf` names the project a ticket belongs to: two
 * projects with one prefix and different repositories give one ID to two GitHub issues.
 */
export function resolveTrackerIssueId(
  ref: TrackerIssueUrlRef,
  projects: readonly TrackerIssueProject[],
  homeOf?: (issueId: string) => string | undefined,
): string | null {
  const site = ref.tracker === 'jira' ? jiraSiteKey(ref.site) : null;
  for (const project of projects) {
    if (!project) continue;
    if ((project.issueTracker === undefined ? project.tracker : project.issueTracker) !== ref.tracker) continue;
    const prefixes = [...(project.issuePrefixes ?? []), project.linearTeam]
      .map((prefix) => (typeof prefix === 'string' ? prefix.trim().toUpperCase() : ''))
      .filter(Boolean);
    if (ref.tracker === 'github') {
      if (!prefixes[0] || (project.issuesRepo ?? project.githubRepo)?.toLowerCase() !== ref.repository) continue;
      const issueId = `${prefixes[0]}-${ref.number}`;
      if (!homeOf || homeOf(issueId) === project.key) return issueId;
      continue;
    }
    if (ref.tracker === 'jira' && (!site || !project.jiraSite || jiraSiteKey(project.jiraSite) !== site)) continue;
    if (prefixes.includes(ref.identifier.slice(0, ref.identifier.lastIndexOf('-')))) return ref.identifier;
  }
  return null;
}
