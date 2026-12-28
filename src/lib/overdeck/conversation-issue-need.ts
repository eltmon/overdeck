/**
 * PAN-7712: a merged issue of a conversation that needs a person, because its
 * close-out is held or its deployment failed. The dashboard server knows that,
 * and `src/lib` cannot import it, so the server registers itself as the source.
 * A CLI process has none and sees no need.
 */
import type { PullRequestLink } from '@overdeck/contracts';

import { countedPullRequests } from './conversation-finished-prs.js';
import { issueOfBranch } from './worked-issues.js';

export interface IssueNeed {
  issueId: string;
  /** One sentence for the row. */
  text: string;
  /** The full reason, for the hover text. */
  details: string;
}

export type IssueNeedSource = (issueId: string) => IssueNeed | null;

let source: IssueNeedSource | null = null;

export function setIssueNeedSource(next: IssueNeedSource | null): void {
  source = next;
}

/** The need of the issue that finished last among those whose branches these pull requests merged or closed. */
export function issueNeedOf(links: readonly PullRequestLink[]): IssueNeed | null {
  if (!source) return null;
  for (const { link } of countedPullRequests(links)) {
    const issueId = issueOfBranch(link.snapshot?.headBranch ?? '');
    const need = issueId ? source(issueId) : null;
    if (need) return need;
  }
  return null;
}
