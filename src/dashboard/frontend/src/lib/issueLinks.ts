// PAN-1610 quick-win: make it easy to jump from any issue surface to the full
// issue on its tracker. Prefer the issue's canonical tracker `url` when we have
// it (covers Linear/GitLab/etc.); otherwise derive a GitHub issues URL: from the
// tickets repository of a project that keeps its tickets apart from its code
// (PAN-8020), else for the known GitHub-tracked prefixes. Returns null when we
// can't resolve a URL, so callers can fall back to plain text.

import type { RegisteredProject } from './registeredProjects';

const GITHUB_REPO_BY_PREFIX: Record<string, string> = {
  PAN: 'eltmon/overdeck',
  KRUX: 'eltmon/krux',
};

/** `tickets` and `code` are `owner/repo`, or null when no one repository is known. */
interface SplitRepositories { tickets: string | null; code: string | null }

let splitByPrefix = new Map<string, SplitRepositories>();

/** App calls it when the registered projects load. Only prefixes of split projects are kept; every other link stays as it was. */
export function setIssueRepositories(projects: readonly Pick<RegisteredProject, 'issuePrefixes' | 'githubRepo' | 'issuesRepo'>[]): void {
  const next = new Map<string, SplitRepositories>();
  const only = (names: string[]) => (new Set(names.map((name) => name.toLowerCase())).size === 1 && names[0] ? names[0] : null);
  for (const prefix of projects.flatMap(({ issuesRepo, issuePrefixes }) => (typeof issuesRepo === 'string' ? issuePrefixes ?? [] : []))) {
    const sharing = projects.filter(({ issuePrefixes }) => issuePrefixes?.includes(prefix));
    next.set(prefix.toUpperCase(), {
      tickets: only(sharing.map(({ issuesRepo, githubRepo }) => issuesRepo ?? githubRepo ?? '')),
      code: only(sharing.map(({ githubRepo }) => githubRepo ?? '')),
    });
  }
  splitByPrefix = next;
}

const splitOf = (issueId: string) => splitByPrefix.get(issueId.trim().replace(/-\d+$/, '').toUpperCase());

/** The code repository of a split project's ticket. Undefined when the ticket's own repository has the code. */
export function issueCodeRepository(issueId: string): string | null | undefined {
  return splitOf(issueId)?.code;
}

export function trackerIssueUrl(issueId: string, explicitUrl?: string | null): string | null {
  if (explicitUrl) return explicitUrl;
  const split = splitOf(issueId);
  const match = (split ? /^([A-Za-z][A-Za-z0-9]*)-(\d+)$/ : /^([A-Za-z]+)-(\d+)$/).exec(issueId.trim());
  if (!match) return null;
  const repo = split ? split.tickets : GITHUB_REPO_BY_PREFIX[match[1].toUpperCase()];
  return repo ? `https://github.com/${repo}/issues/${match[2]}` : null;
}

/** Whether both addresses name one page: origin and path, in any case, without a slash at the end, query or fragment. */
export function isSamePage(a: string, b: string | null): boolean {
  if (!b) return false;
  const pageOf = (address: string) => {
    const { origin, pathname } = new URL(address);
    return `${origin}${pathname.replace(/\/+$/, '')}`.toLowerCase();
  };
  try {
    return pageOf(a) === pageOf(b);
  } catch {
    return false;
  }
}

/**
 * The GitHub "open a pull request" URL for a branch, or null when there is none. `codeRepository` is
 * `issueCodeRepository(id)`; without it the code is in the repository of the issue URL.
 */
export function githubCompareUrl(issueUrl: string | null, branch: string, codeRepository?: string | null): string | null {
  if (codeRepository === null) return null;
  const issueRepository = issueUrl ? /^https:\/\/github\.com\/([^/]+\/[^/]+)\/issues\/\d+$/.exec(issueUrl)?.[1] : undefined;
  const repository = codeRepository ?? issueRepository;
  return repository ? `https://github.com/${repository}/compare/main...${encodeURIComponent(branch)}?expand=1` : null;
}
