/** What the merge of a thread's pull requests says on the root's row in the conversation list (PAN-7712). */
import type { PullRequestLink } from '@overdeck/contracts';

import { countedPullRequests } from './conversation-finished-prs.js';
import { groupByDisplayRoot, ownMembersOf } from './conversation-groups.js';
import { issueNeedOf, type IssueNeed } from './conversation-issue-need.js';
import type { ConversationTriage } from './conversation-triage-store.js';
import type { LegacyConversation } from './conversations.js';

export interface ThreadFields {
  /** On a root that is not settled. */
  issueNeed?: IssueNeed;
  /** On a root that a merge settled: the pull request that finished last before that. */
  settledPullRequest?: { number: number; url: string; state: 'merged' | 'closed' };
}

/** By root name. A root with nothing to say is absent. */
export function threadFieldsByRoot(
  rows: readonly LegacyConversation[],
  links: ReadonlyMap<string, readonly PullRequestLink[]>,
  triage: ReadonlyMap<string, ConversationTriage>,
): Map<string, ThreadFields> {
  const byRoot = new Map<string, ThreadFields>();
  for (const members of groupByDisplayRoot(rows).values()) {
    const root = members[0]!;
    const own = ownMembersOf(members).flatMap((member) => links.get(member.name) ?? []);
    if (own.length === 0) continue;
    const { settledAt, settleReason } = triage.get(root.name) ?? {};
    if (!settledAt) {
      const issueNeed = issueNeedOf(own);
      if (issueNeed) byRoot.set(root.name, { issueNeed });
    } else if (settleReason === 'merge') {
      const last = countedPullRequests(own).find(({ finishedAtMs }) => finishedAtMs <= Date.parse(settledAt))?.link;
      if (last) byRoot.set(root.name, { settledPullRequest: { number: last.number, url: last.url, state: last.snapshot?.state === 'closed' ? 'closed' : 'merged' } });
    }
  }
  return byRoot;
}
