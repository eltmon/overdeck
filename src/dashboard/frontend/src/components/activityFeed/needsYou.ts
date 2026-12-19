/** What the Needs you section lists (PAN-6732 FR-7). Pure. */
import type { ChannelPermissionRequestSnapshot, FeedEntryRow, FeedIssueRow, FeedRow } from '@overdeck/contracts';
import type { Decision } from '../../lib/useDecisions';

export type NeedsYouItem =
  | { readonly key: string; readonly kind: 'decision'; readonly decision: Decision; readonly issueRow: FeedIssueRow | null }
  | { readonly key: string; readonly kind: 'issue'; readonly row: FeedIssueRow }
  | { readonly key: string; readonly kind: 'entry'; readonly row: FeedEntryRow };

type PermissionRequests = Readonly<Record<string, Pick<ChannelPermissionRequestSnapshot, 'requestId' | 'agentId'>>>;

/** A decision already stands for this Activity row: the disk alert, a bot's request, or an agent's permission request. */
function shownAsDecision(row: FeedEntryRow, decisions: readonly Decision[], permissions: PermissionRequests): boolean {
  const asker = Object.values(permissions).find((request) => row.key === `entry:permission-request:${request.requestId}`)?.agentId;
  return decisions.some((decision) =>
    (decision.diskAlert !== undefined && row.family === 'disk')
    || (decision.connectorRequest !== undefined && row.key === `entry:connector-access-request:${decision.connectorRequest.id}`)
    || (asker !== undefined && decision.id === asker));
}

/**
 * Live decisions first, then the feed rows that need a person. When both name the same issue they are
 * one item: the decision, which can be answered, carrying the feed row's stage and retry. A linked
 * machine's decision never stands for a local issue row.
 */
export function needsYouItems(decisions: readonly Decision[], rows: readonly FeedRow[], permissions: PermissionRequests = {}): NeedsYouItem[] {
  const issueRows = new Map<string, FeedIssueRow>();
  for (const row of rows) if (row.kind === 'issue') issueRows.set(row.issueId.toUpperCase(), row);
  const claimed = new Set<string>();
  const items: NeedsYouItem[] = decisions.map((decision) => {
    const issueId = decision.remote ? undefined : decision.issueId?.toUpperCase();
    const issueRow = issueId !== undefined && !claimed.has(issueId) ? issueRows.get(issueId) ?? null : null;
    if (issueId !== undefined) claimed.add(issueId);
    return { key: `${decision.source}:${decision.id}`, kind: 'decision', decision, issueRow };
  });
  for (const row of rows) {
    if (row.kind === 'issue') {
      if (!claimed.has(row.issueId.toUpperCase())) items.push({ key: row.key, kind: 'issue', row });
    } else if (!shownAsDecision(row, decisions, permissions)) {
      items.push({ key: row.key, kind: 'entry', row });
    }
  }
  return items;
}
