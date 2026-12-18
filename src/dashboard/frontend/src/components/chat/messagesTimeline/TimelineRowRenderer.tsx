import { memo } from 'react';
import type { WorkingPhase } from '../../../lib/workingPhase';
import type { SubagentSummary } from '../chat-types';
import type { TurnChanges } from './turnChanges';
import type { MessagesTimelineRow } from '../MessagesTimeline.logic';
import { PlanCard } from '../PlanCard';
import { AssistantMessageRow, UserMessageRow } from './messageRows';
import { WorkLogGroup } from './workLogRows';
import { CommandResultRow } from './CommandResultRow';
import { PaneChoiceAnsweredRow, PaneChoiceCard } from './PaneChoiceCard';
import { UsageLimitReachedCard } from './UsageLimitReachedCard';
import {
  CompactBoundaryDivider,
  CompactingIndicator,
  SessionPermissionsRow,
  WorkingIndicator,
} from './dividers';

interface RowProps {
  row: MessagesTimelineRow;
  isStreaming: boolean;
  /** PAN-6445 — conversation-wide streaming flag for Edit from here; defaults to isStreaming. */
  editFromHereDisabled?: boolean;
  conversationName?: string;
  cwd?: string;
  issueId?: string | null;
  /** PAN-5353 — a queued optimistic bubble may offer Send now. */
  sendNowAvailable?: boolean;
  agentId?: string;
  subagentByToolUseId?: ReadonlyMap<string, SubagentSummary>;
  onOpenSubagent?: (toolUseId: string) => void;
  turnChanges?: TurnChanges;
  hideToolCalls?: boolean;
  workingPhase?: WorkingPhase;
  onConfirmCommand?: (messageId: string, typedText?: string) => Promise<void>;
  /** PAN-3113 — switch the panel to terminal mode ("Open terminal" on the card). */
  onOpenTerminal?: () => void;
  /** PAN-3113 — record a dashboard-answered pane choice. */
  onPaneChoiceAnswered?: (signature: string, label: string) => void;
  /** PAN-4498 — main conversation timeline only: role icons bookmark messages. */
  bookmarkable?: boolean;
  /** PAN-4642 — main timeline only: selected message text can be cited into the composer. */
  citeConversationName?: string;
  /** PAN-5852 — main timeline only: user rows offer Edit from here for this conversation. */
  editFromHereConversationName?: string;
  /** PAN-5852 — set only on a finished turn's last assistant row. */
  forkFromHereConversationName?: string;
  forkFromHereLastRowId?: string | null;
}

export const TimelineRowRenderer = memo(function TimelineRowRenderer({ row, isStreaming, editFromHereDisabled, conversationName, cwd, issueId, sendNowAvailable, agentId, subagentByToolUseId, onOpenSubagent, turnChanges, hideToolCalls, workingPhase, onConfirmCommand, onOpenTerminal, onPaneChoiceAnswered, bookmarkable, citeConversationName, editFromHereConversationName, forkFromHereConversationName, forkFromHereLastRowId }: RowProps) {
  if (row.kind === 'working') {
    return <WorkingIndicator startedAt={row.createdAt} phase={workingPhase} />;
  }
  if (row.kind === 'work') {
    return <WorkLogGroup entries={row.groupedEntries} hideToolCalls={hideToolCalls} cwd={cwd} issueId={issueId} subagentByToolUseId={subagentByToolUseId} onOpenSubagent={onOpenSubagent} />;
  }
  if (row.kind === 'proposed-plan') {
    return <PlanCard plan={row.plan} conversationName={conversationName ?? ''} />;
  }
  if (row.kind === 'pending-choice') {
    return (
      <PaneChoiceCard
        key={row.choice.signature}
        choice={row.choice}
        conversationName={conversationName}
        onOpenTerminal={onOpenTerminal}
        onAnswered={onPaneChoiceAnswered}
      />
    );
  }
  if (row.kind === 'answered-choice') {
    return <PaneChoiceAnsweredRow answered={row.answered} />;
  }
  if (row.kind === 'usage-limit') {
    return <UsageLimitReachedCard entry={row.entry} />;
  }
  if (row.kind === 'compact-boundary') {
    return <CompactBoundaryDivider boundary={row.boundary} />;
  }
  if (row.kind === 'compacting') {
    return <CompactingIndicator />;
  }
  if (row.message.commandResult) {
    return <CommandResultRow message={row.message} onConfirm={onConfirmCommand} />;
  }
  if (row.message.role === 'system') {
    return <SessionPermissionsRow message={row.message} />;
  }
  if (row.message.role === 'user') {
    return (
      <UserMessageRow
        message={row.message}
        cwd={cwd}
        issueId={issueId}
        bookmarkable={bookmarkable}
        citeConversationName={citeConversationName}
        sendNowConversationName={sendNowAvailable ? conversationName : undefined}
        sendNowAgentId={agentId}
        editFromHereConversationName={editFromHereConversationName}
        editFromHereDisabled={editFromHereDisabled ?? isStreaming}
      />
    );
  }
  return (
    <AssistantMessageRow
      message={row.message}
      durationStart={row.durationStart}
      isStreaming={isStreaming}
      cwd={cwd}
      issueId={issueId}
      turnChanges={turnChanges}
      bookmarkable={bookmarkable}
      citeConversationName={citeConversationName}
      forkFromHereConversationName={forkFromHereConversationName}
      forkFromHereLastRowId={forkFromHereLastRowId}
    />
  );
});
