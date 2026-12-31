/**
 * The pinned Needs you section (PAN-6732 FR-7): exactly the list that the top bar counts (PAN-7283),
 * one entry per item, what halts an agent first. Decisions render through the `DecisionCard` switch,
 * so a kind with its own card (MCP sign-in, secret request, budget hold…) keeps its controls.
 *
 * A question that this tab closed without an answer is not counted anywhere, but it still waits. It
 * is listed below on its own, because this is where it is found again.
 */
import { countNeedsYou, blockingFirst, FEED_CONDITION_TITLES, otherReason, severalWaiting, subjectDecision, type FeedEntryRow, type FeedIssueRow, type PendingInputSubject } from '@overdeck/contracts';
import { useAskUserQuestionUiStore } from '../../lib/askUserQuestionUiStore';
import { navigateToDecisionSubject } from '../../lib/navigateToDecision';
import { targetHostLabel } from '../../lib/needsYouTarget';
import { describePendingInput } from '../../lib/pendingInput';
import { issueOpenedBy, type NeedsYouItem } from '../../lib/selectors/needsYou';
import { openIssueFromClick } from '../../lib/openIssue';
import type { Decision } from '../../lib/useDecisions';
import { DecisionCard, DeftExternalNotes } from '../DecisionCard';
import { describeDecision } from '../describeDecision';
import { openPath } from '../home/advanced/homeLinks';
import { AcceptRecommendations } from '../needsYou/AgentQuestionCard';
import { IssueRowActions } from '../needsYou/NeedsYouRowActions';
import { FeedBadge, FeedButton, FeedRow, StageBadge } from './FeedRow';
import { needsYouCount, useNeedsYouGaps } from '../../lib/needsYouPush';
import { FeedSectionList } from './FeedSection';
import { clockTime, familyLink, linkLabel, splitMessage } from './feedText';
import { IssueTimeline } from './IssueTimeline';
import { EntryDetail } from './SystemFeedRow';
import { useIssueTitle } from './useIssueTitle';

function OpenIssueButton({ issueId }: { issueId: string }) {
  return <FeedButton onClick={() => openIssueFromClick(issueId)}>Open issue</FeedButton>;
}

/** Who asks, from the agent id: `agent-<issue>` is the issue's own work agent. */
function asker(decision: Decision): string {
  if (decision.source === 'conversation') return 'The conversation';
  if (decision.id === `agent-${decision.issueId?.toLowerCase()}`) return 'The work agent';
  return decision.id.startsWith('planning-') ? 'The planning agent' : 'An agent';
}

function DecisionFeedRow({ decision, issueRow, asked, now }: { decision: Decision; issueRow: FeedIssueRow | null; /** Everyone who waits at the entry. */ asked?: PendingInputSubject[]; now: Date }) {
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
  const failure = issueRow && otherReason({ row: issueRow, subjects: asked });
  // The issue of another machine is not in this dashboard.
  const issueId = decision.remote ? null : decision.issueId;

  return (
    <FeedRow
      testId={`needs-you-row-${decision.id}`}
      id={decision.issueId}
      title={conversation ? decision.label : issueTitle ?? decision.label}
      badge={<StageBadge stage="needs-you" />}
      at={decision.since}
      now={now}
      onOpen={issueId ? () => openIssueFromClick(issueId) : undefined}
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
          {issueRow && failure && <IssueRowActions row={issueRow} />}
          {conversation && <FeedButton onClick={() => navigateToDecisionSubject(decision)}>Open conversation</FeedButton>}
          {issueId && <OpenIssueButton issueId={issueId} />}
        </>
      }
    >
      {issueId
        ? <IssueTimeline issueId={issueId} now={now} link={issueRow?.link} />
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
  return (
    <FeedRow
      testId={`needs-you-row-${row.issueId}`}
      id={row.issueId}
      title={title ?? row.summary}
      badge={<StageBadge stage={row.stage} />}
      at={row.at}
      now={now}
      summary={title ? row.summary : undefined}
      onOpen={() => openIssueFromClick(row.issueId)}
      actions={
        <>
          <IssueRowActions row={row} />
          <OpenIssueButton issueId={row.issueId} />
        </>
      }
    >
      <IssueTimeline issueId={row.issueId} now={now} link={row.link} />
    </FeedRow>
  );
}

/** A Flywheel request, or an issue without an Activity row. */
function PlainFeedRow({ item, now }: { item: NeedsYouItem; now: Date }) {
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
      opensIssue={issueOpenedBy(item) !== undefined}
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

/** A host condition or other system row that waits for a person. */
function NeedsYouEntryRow({ row, now }: { row: FeedEntryRow; now: Date }) {
  const condition = FEED_CONDITION_TITLES[row.family];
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

/** A decision card brings its own frame from decisions.module.css; here the list, or the dialog, is the frame. */
export const FRAMELESS = '[&>*]:!rounded-none [&>*]:!border-0 [&>*]:!bg-transparent';

function NeedsYouEntry({ item, now }: { item: NeedsYouItem; now: Date }) {
  if (item.subjects) {
    const several = severalWaiting(item.subjects);
    return (
      <div data-testid={several ? 'needs-you-several' : undefined}>
        {several && <p className="px-2.5 pt-2 text-[12px] font-medium text-muted-foreground @[560px]:px-3">{several}</p>}
        {item.subjects.map((subject, index) => (
          <DecisionFeedRow key={`${subject.source}:${subject.agentId}`} decision={subjectDecision(subject)} issueRow={index === 0 ? item.row ?? null : null} asked={item.subjects} now={now} />
        ))}
      </div>
    );
  }
  if (item.decision) {
    return (
      <div className={FRAMELESS}>
        <DecisionCard decision={item.decision} renderRow={(decision) => <DecisionFeedRow decision={decision} issueRow={item.row ?? null} now={now} />} />
      </div>
    );
  }
  if (item.row) return <NeedsYouIssueRow row={item.row} now={now} />;
  return item.entry ? <NeedsYouEntryRow row={item.entry} now={now} /> : <PlainFeedRow item={item} now={now} />;
}

export function NeedsYouSection({ items, dismissed, now }: { items: readonly NeedsYouItem[]; dismissed: readonly NeedsYouItem[]; now: Date }) {
  const gaps = useNeedsYouGaps();
  return (
    <>
      <AcceptRecommendations className="mb-2" questions={items.flatMap((item) => (item.decision?.agentQuestion ? [item.decision.agentQuestion] : []))} />
      <FeedSectionList title="Needs you" count={items.length === 0 ? 0 : needsYouCount(countNeedsYou(items), gaps)} testId="needs-you">
        {blockingFirst(items).map((item) => <li key={item.key}><NeedsYouEntry item={item} now={now} /></li>)}
      </FeedSectionList>
      <FeedSectionList title="Closed without an answer" count={countNeedsYou(dismissed)} testId="needs-you-dismissed">
        {dismissed.map((item) => <li key={item.key}><NeedsYouEntry item={item} now={now} /></li>)}
      </FeedSectionList>
      <DeftExternalNotes />
    </>
  );
}
