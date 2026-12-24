/**
 * What a Needs-you item offers beside its Open button, the same on every surface (PAN-7283):
 *  - an issue row's own actions: Retry start, Open conversation, Start agent (PAN-7274);
 *  - one button per question when several agents ask about one issue, so that nobody waits unseen.
 * Renders nothing for any other item.
 */
import { rowNeedsAgentFor, severalWaiting, type FeedIssueRow, type PendingInputSubject } from '@overdeck/contracts';
import { openPendingInputSubject } from '../../lib/navigateToDecision';
import type { NeedsYouItem } from '../../lib/selectors/needsYou';
import { FeedButton } from '../activityFeed/FeedRow';
import { linkLabel } from '../activityFeed/feedText';
import { RetryStartButton } from '../activityFeed/RetryStartButton';
import { StartAgentButton } from '../activityFeed/StartAgentButton';
import { openPath } from '../home/advanced/homeLinks';

interface ActionProps {
  role?: 'menuitem';
  /** Called by a button that goes elsewhere or opens a dialog, so that a menu around it closes. */
  onLeave?: () => void;
}

export function IssueRowActions({ row, role, onLeave }: { row: FeedIssueRow } & ActionProps) {
  const needsAgent = rowNeedsAgentFor(row) !== null;
  const link = needsAgent ? row.link : null;
  return (
    <>
      {row.retry === 'agent-start' && <RetryStartButton issueId={row.issueId} role={role} />}
      {link && <FeedButton primary role={role} onClick={() => { onLeave?.(); openPath(link); }}>{linkLabel(link)}</FeedButton>}
      {needsAgent && <StartAgentButton row={row} role={role} onLeave={onLeave} />}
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

export function NeedsYouRowActions({ item, role, onLeave }: { item: Pick<NeedsYouItem, 'row' | 'subjects'> } & ActionProps) {
  const subjects = item.subjects ?? [];
  return (
    <>
      {subjects.length > 1 && subjects.map((subject, index) => (
        <FeedButton key={`${subject.source}:${subject.agentId}`} role={role} title={askerName(subject)} onClick={() => { onLeave?.(); openPendingInputSubject(subject); }}>
          {`${subject.pendingAskUserQuestion ? 'Question' : 'Request'} ${index + 1}`}
        </FeedButton>
      ))}
      {item.row && <IssueRowActions row={item.row} role={role} onLeave={onLeave} />}
    </>
  );
}
