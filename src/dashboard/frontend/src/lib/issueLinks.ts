// PAN-1610 quick-win: make it easy to jump from any issue surface to the full
// issue on its tracker. Prefer the issue's canonical tracker `url` when we have
// it (covers Linear/GitLab/etc.); otherwise derive a GitHub issues URL for the
// known GitHub-tracked prefixes. Returns null when we can't resolve a URL, so
// callers can fall back to plain text.

const GITHUB_REPO_BY_PREFIX: Record<string, string> = {
  PAN: 'eltmon/overdeck',
  KRUX: 'eltmon/krux',
};

export function trackerIssueUrl(issueId: string, explicitUrl?: string | null): string | null {
  if (explicitUrl) return explicitUrl;
  const match = /^([A-Za-z]+)-(\d+)$/.exec(issueId.trim());
  if (!match) return null;
  const repo = GITHUB_REPO_BY_PREFIX[match[1].toUpperCase()];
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

/** The GitHub "open a pull request" URL for a branch, or null when the tracker is not GitHub. */
export function githubCompareUrl(issueUrl: string | null, branch: string): string | null {
  if (!issueUrl) return null;
  const match = /^(https:\/\/github\.com\/[^/]+\/[^/]+)\/issues\/\d+$/.exec(issueUrl);
  return match ? `${match[1]}/compare/main...${encodeURIComponent(branch)}?expand=1` : null;
}
