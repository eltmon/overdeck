/** What the Needs you section lists (PAN-6732 FR-7). Pure. */
import type { ChannelPermissionRequestSnapshot, FeedEntryRow, FeedIssueRow, FeedRow } from '@overdeck/contracts';
import type { NeedsYouItem as CountedItem } from '../../lib/selectors/needsYou';
import type { Decision } from '../../lib/useDecisions';

export type NeedsYouItem =
  | { readonly key: string; readonly kind: 'decision'; readonly decision: Decision; readonly issueRow: FeedIssueRow | null }
  /** Counted by the top bar with nothing else here to stand for it: a Flywheel request, or an issue that needs attention. */
  | { readonly key: string; readonly kind: 'counted'; readonly item: CountedItem }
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

/** A decision row answers this top-bar item. The usage-limit hold stands for every session it holds. */
function shownByDecision(item: CountedItem, decisions: readonly Decision[]): boolean {
  if (item.decision) return decisions.some((decision) => decision.id === item.decision?.id);
  const subject = item.subject;
  return subject !== undefined && decisions.some((decision) =>
    (!decision.remote && decision.source === subject.source && decision.id === subject.agentId)
    || decision.usageLimitHold?.entries.some((entry) => entry.id === subject.agentId) === true);
}

/**
 * Live decisions first, then what else the top bar counts, then the feed rows that need a person.
 * When a decision and a feed row name the same issue they are one item: the decision, which can be
 * answered, carrying the feed row's stage and retry. A linked machine's decision never stands for a
 * local issue row. `counted` is the top bar's list, so this one can hold more but never less (PAN-6848).
 */
export function needsYouItems(
  decisions: readonly Decision[],
  rows: readonly FeedRow[],
  permissions: PermissionRequests = {},
  counted: readonly CountedItem[] = [],
): NeedsYouItem[] {
  const issueRows = new Map<string, FeedIssueRow>();
  for (const row of rows) if (row.kind === 'issue') issueRows.set(row.issueId.toUpperCase(), row);
  const claimed = new Set<string>();
  const items: NeedsYouItem[] = decisions.map((decision) => {
    const issueId = decision.remote ? undefined : decision.issueId?.toUpperCase();
    const issueRow = issueId !== undefined && !claimed.has(issueId) ? issueRows.get(issueId) ?? null : null;
    if (issueId !== undefined) claimed.add(issueId);
    return { key: `${decision.source}:${decision.id}`, kind: 'decision', decision, issueRow };
  });
  for (const item of counted) {
    // A Flywheel request is its own ask, even when it names an issue that has a row.
    const issueShown = item.kind !== 'flywheel' && item.issueId !== undefined && (claimed.has(item.issueId) || issueRows.has(item.issueId));
    if (!issueShown && !shownByDecision(item, decisions)) items.push({ key: item.key, kind: 'counted', item });
  }
  for (const row of rows) {
    if (row.kind === 'issue') {
      if (!claimed.has(row.issueId.toUpperCase())) items.push({ key: row.key, kind: 'issue', row });
    } else if (!shownAsDecision(row, decisions, permissions)) {
      items.push({ key: row.key, kind: 'entry', row });
    }
  }
  return items;
}
