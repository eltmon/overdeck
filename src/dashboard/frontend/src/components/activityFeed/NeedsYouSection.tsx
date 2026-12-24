/**
 * The pinned Needs you section (PAN-6732 FR-7): every decision `useDecisions` knows, whatever else the
 * top bar counts (PAN-6848), and the feed rows that stay until a person acts. Decisions render through
 * the `DecisionCard` switch, so a kind with its own card (MCP sign-in, secret request, budget hold…)
 * keeps its controls.
 * Never filtered by project or by a dismissed dialog: this is where a decision is found again.
 */
import { rowNeedsAgentFor, type FeedEntryRow, type FeedIssueRow } from '@overdeck/contracts';
import { useAskUserQuestionUiStore } from '../../lib/askUserQuestionUiStore';
import { navigateToDecisionSubject } from '../../lib/navigateToDecision';
import { targetHostLabel } from '../../lib/needsYouTarget';
import { describePendingInput } from '../../lib/pendingInput';
import type { NeedsYouItem as CountedItem } from '../../lib/selectors/needsYou';
import { useDashboardStore } from '../../lib/store';
import type { Decision } from '../../lib/useDecisions';
import { DecisionCard, DeftExternalNotes } from '../DecisionCard';
import { describeDecision } from '../describeDecision';
import { openPath } from '../home/advanced/homeLinks';
import { AcceptRecommendations } from '../needsYou/AgentQuestionCard';
import { FeedBadge, FeedButton, FeedRow, StageBadge } from './FeedRow';
import { FeedSectionList } from './FeedSection';
import { clockTime, familyLink, linkLabel, splitMessage } from './feedText';
import { IssueTimeline } from './IssueTimeline';
import type { NeedsYouItem } from './needsYou';
import { RetryStartButton } from './RetryStartButton';
import { StartAgentButton } from './StartAgentButton';
import { EntryDetail } from './SystemFeedRow';
import { useIssueTitle } from './useIssueTitle';

function OpenIssueButton({ issueId }: { issueId: string }) {
  const openIssue = useDashboardStore((state) => state.openIssue);
  return <FeedButton onClick={() => openIssue(issueId)}>Open issue</FeedButton>;
}

/** Who asks, from the agent id: `agent-<issue>` is the issue's own work agent. */
function asker(decision: Decision): string {
  if (decision.source === 'conversation') return 'The conversation';
  if (decision.id === `agent-${decision.issueId?.toLowerCase()}`) return 'The work agent';
  return decision.id.startsWith('planning-') ? 'The planning agent' : 'An agent';
}

function DecisionFeedRow({ decision, issueRow, now }: { decision: Decision; issueRow: FeedIssueRow | null; now: Date }) {
  const requestReopen = useAskUserQuestionUiStore((state) => state.requestReopen);
  const issueTitle = useIssueTitle(decision.issueId, decision.issueTitle ?? issueRow?.title);
  const { prompt, heldOnly, permissionOnly, chips } = describeDecision(decision);
  const conversation = decision.source === 'conversation';
  const question = decision.pendingAskUserQuestion?.questions?.[0]?.question !== undefined;
  const kind = describePendingInput(decision.kinds, decision.turnEndAssessment);
  const questions = decision.pendingAskUserQuestion?.questions?.length ?? 0;
  const notes = [
    ...(question || kind === prompt ? [] : [kind]),
    ...(questions > 1 ? [`${questions} questions`] : []),
    ...(conversation ? ['Conversation'] : []),
    ...(conversation && decision.issueId && issueTitle ? [issueTitle] : []),
    ...(decision.machineLabel ? [`on ${decision.machineLabel}`] : []),
    ...chips,
  ];
  // The decision is what can be answered; a failure of the same issue still has to be told.
  const failure = issueRow && issueRow.stage !== 'needs-you' ? issueRow.summary : null;

  return (
    <FeedRow
      testId={`needs-you-row-${decision.id}`}
      id={decision.issueId}
      title={conversation ? decision.label : issueTitle ?? decision.label}
      badge={<StageBadge stage="needs-you" />}
      at={decision.since}
      now={now}
      summary={question ? `${asker(decision)} asks: ${prompt}` : prompt}
      note={
        <>
          {failure && <span>{failure}</span>}
          {decision.permissionCommand && <span className="truncate font-mono text-[11px]" title={decision.permissionCommand}>{decision.permissionCommand}</span>}
          {notes.length > 0 && <span>{notes.join(' · ')}</span>}
        </>
      }
      actions={
        <>
          {!heldOnly && !decision.remote && (
            // PAN-6014: a permission prompt is answered in its conversation view, not a dialog.
            <FeedButton primary onClick={() => (permissionOnly ? navigateToDecisionSubject(decision) : requestReopen(decision.id))}>Answer</FeedButton>
          )}
          {issueRow?.retry === 'agent-start' && <RetryStartButton issueId={issueRow.issueId} />}
          {conversation && <FeedButton onClick={() => navigateToDecisionSubject(decision)}>Open conversation</FeedButton>}
          {decision.issueId && !decision.remote && <OpenIssueButton issueId={decision.issueId} />}
        </>
      }
    >
      {decision.issueId && !decision.remote
        ? <IssueTimeline issueId={decision.issueId} now={now} link={issueRow?.link} />
        : (
          <p className="border-t border-dashed border-border pt-2 text-muted-foreground">
            <span className="font-mono-ui text-[11px]">{decision.id}</span>
            {decision.since && ` has waited since ${new Date(decision.since).toLocaleString()}.`}
          </p>
        )}
    </FeedRow>
  );
}

function NeedsYouIssueRow({ row, now }: { row: FeedIssueRow; now: Date }) {
  const title = useIssueTitle(row.issueId, row.title);
  const needsAgent = rowNeedsAgentFor(row) !== null;
  const link = needsAgent ? row.link : null;
  return (
    <FeedRow
      testId={`needs-you-row-${row.issueId}`}
      id={row.issueId}
      title={title ?? row.summary}
      badge={<StageBadge stage={row.stage} />}
      at={row.at}
      now={now}
      summary={title ? row.summary : undefined}
      actions={
        <>
          {row.retry === 'agent-start' && <RetryStartButton issueId={row.issueId} />}
          {link && <FeedButton primary onClick={() => openPath(link)}>{linkLabel(link)}</FeedButton>}
          {needsAgent && <StartAgentButton row={row} />}
          <OpenIssueButton issueId={row.issueId} />
        </>
      }
    >
      <IssueTimeline issueId={row.issueId} now={now} link={row.link} />
    </FeedRow>
  );
}

/** An item only the top bar's list knows. It opens what the top bar opens. */
function CountedFeedRow({ item, now }: { item: CountedItem; now: Date }) {
  const issueTitle = useIssueTitle(item.issueId);
  const flywheel = item.kind === 'flywheel';
  // A title is cut to fit its line, so a request is never the title: it has to be read in full.
  const title = issueTitle ?? (flywheel ? 'Flywheel request' : item.issueId ? item.ask : item.title);
  return (
    <FeedRow
      testId={flywheel ? 'needs-you-flywheel-row' : `needs-you-row-${item.issueId ?? item.key}`}
      id={item.issueId}
      title={title}
      badge={<StageBadge stage="needs-you" />}
      at={item.since ?? ''}
      now={now}
      summary={title === item.ask ? undefined : item.ask}
      note={flywheel && issueTitle && <span>Flywheel request</span>}
      onOpen={item.open}
      actions={
        <>
          <FeedButton onClick={item.open}>{flywheel ? 'Open Flywheel' : item.issueId ? 'Open issue' : 'Open'}</FeedButton>
          {item.target && (
            <a
              href={item.target}
              target="_blank"
              rel="noopener noreferrer"
              className="self-center text-[12px] text-primary-ink underline-offset-[3px] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {targetHostLabel(item.target)}
            </a>
          )}
        </>
      }
    />
  );
}

const CONDITIONS: Partial<Record<FeedEntryRow['family'], string>> = {
  memory: 'Memory is critical',
  cpu: 'The CPU is overloaded',
  disk: 'Disk space is critical',
  process: 'A process is running away',
};

/** A host condition or other system row that waits for a person. */
function NeedsYouEntryRow({ row, now }: { row: FeedEntryRow; now: Date }) {
  const condition = CONDITIONS[row.family];
  const text = splitMessage(row.message);
  const link = row.link ?? familyLink(row.family);
  return (
    <FeedRow
      testId="needs-you-system-row"
      title={condition ?? text.title}
      badge={condition ? <FeedBadge label="Critical" signal="broken" /> : <StageBadge stage={row.level === 'error' ? 'failed' : 'needs-you'} />}
      at={row.at}
      now={now}
      summary={(condition ? row.message : text.rest) || undefined}
      note={row.since !== row.at && <span>Started at {clockTime(row.since)}.</span>}
      actions={<FeedButton onClick={() => openPath(link)}>{linkLabel(link)}</FeedButton>}
    >
      <EntryDetail entry={row} />
    </FeedRow>
  );
}

export function NeedsYouSection({ items, now }: { items: readonly NeedsYouItem[]; now: Date }) {
  return (
    <>
      <AcceptRecommendations className="mb-2" questions={items.flatMap((item) => (item.kind === 'decision' && item.decision.agentQuestion ? [item.decision.agentQuestion] : []))} />
      <FeedSectionList title="Needs you" count={items.length} testId="needs-you">
        {items.map((item) => (
          // A decision card brings its own frame from decisions.module.css; here the list is the frame.
          <li key={item.key} className={item.kind === 'decision' ? '[&>*]:!rounded-none [&>*]:!border-0 [&>*]:!bg-transparent' : undefined}>
            {item.kind === 'decision'
              ? <DecisionCard decision={item.decision} renderRow={(decision) => <DecisionFeedRow decision={decision} issueRow={item.issueRow} now={now} />} />
              : item.kind === 'counted'
                ? <CountedFeedRow item={item.item} now={now} />
                : item.kind === 'issue'
                  ? <NeedsYouIssueRow row={item.row} now={now} />
                  : <NeedsYouEntryRow row={item.row} now={now} />}
          </li>
        ))}
      </FeedSectionList>
      <DeftExternalNotes />
    </>
  );
}
