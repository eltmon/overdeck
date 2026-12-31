/**
 * What a Needs-you item offers beside its Open button, the same on every surface (PAN-7283):
 *  - an issue row's own actions: Retry start, Open conversation, Start agent (PAN-7274);
 *  - one button per question when several agents ask about one issue, so that nobody waits unseen.
 * Renders nothing for any other item.
 */
import type { ReactNode } from 'react';
import { rowNeedsAgentFor, severalWaiting, type FeedIssueRow, type PendingInputSubject } from '@overdeck/contracts';
import { openPendingInputSubject } from '../../lib/navigateToDecision';
import type { NeedsYouItem } from '../../lib/selectors/needsYou';
import { FeedButton } from '../activityFeed/FeedRow';
import { linkLabel } from '../activityFeed/feedText';
import { RetryStartButton } from '../activityFeed/RetryStartButton';
import { StartAgentButton } from '../activityFeed/StartAgentButton';
import { openPath } from '../home/advanced/homeLinks';

interface ActionProps {
  /** Called by a button that goes elsewhere or opens a dialog, so that a panel around it closes. */
  onLeave?: () => void;
}

export function IssueRowActions({ row, onLeave, only, fallback }: {
  row: FeedIssueRow;
  /** 'first' shows one button, the first that works now, or else `fallback` (PAN-8034). */
  only?: 'first';
  fallback?: ReactNode;
} & ActionProps) {
  const needsAgent = rowNeedsAgentFor(row) !== null;
  const link = needsAgent ? row.link : null;
  const openLink = link && <FeedButton primary onClick={() => { onLeave?.(); openPath(link); }}>{linkLabel(link)}</FeedButton>;
  if (only === 'first') {
    const next = openLink || (needsAgent ? <StartAgentButton row={row} onLeave={onLeave} fallback={fallback} /> : fallback);
    return row.retry === 'agent-start' ? <RetryStartButton issueId={row.issueId} fallback={next} /> : <>{next}</>;
  }
  return (
    <>
      {row.retry === 'agent-start' && <RetryStartButton issueId={row.issueId} />}
      {openLink}
      {needsAgent && <StartAgentButton row={row} onLeave={onLeave} />}
    </>
  );
}

function askerName(subject: PendingInputSubject): string {
  const name = subject.conversationTitle ?? subject.agentId;
  const question = subject.pendingAskUserQuestion?.questions?.[0]?.question;
  return question ? `${name}: ${question}` : name;
}

/** Whether `NeedsYouRowActions` has something to show. */
export function hasRowActions(item: Pick<NeedsYouItem, 'row' | 'subjects'>): boolean {
  return severalWaiting(item.subjects) !== null || (item.row !== undefined && (item.row.retry === 'agent-start' || rowNeedsAgentFor(item.row) !== null));
}

export function NeedsYouRowActions({ item, onLeave }: { item: Pick<NeedsYouItem, 'row' | 'subjects'> } & ActionProps) {
  const subjects = item.subjects ?? [];
  return (
    <>
      {subjects.length > 1 && subjects.map((subject, index) => (
        <FeedButton key={`${subject.source}:${subject.agentId}`} title={askerName(subject)} onClick={() => { onLeave?.(); openPendingInputSubject(subject); }}>
          {`${subject.pendingAskUserQuestion ? 'Question' : 'Request'} ${index + 1}`}
        </FeedButton>
      ))}
      {item.row && <IssueRowActions row={item.row} onLeave={onLeave} />}
    </>
  );
}
