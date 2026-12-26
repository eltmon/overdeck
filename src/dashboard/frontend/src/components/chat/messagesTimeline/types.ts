import type { WorkingPhase } from '../../../lib/workingPhase';
import type { ChatMessage, CompactBoundary, ProposedPlan, SubagentSummary, WorkLogEntry } from '../chat-types';
import type { TurnChanges } from './turnChanges';
import type { FailedMessage } from '../ConversationPanel';
import type { RoundVerdict } from '../../CommandDeck/RoundCard';
import type { AnsweredPaneChoice, PendingPaneChoice } from '../../../lib/paneChoice';
import type { JumpTarget } from '../useOlderHistory';
import type { UsageLimitHoldEntry } from '@overdeck/contracts';

/**
 * Visual divider injected into the timeline between review rounds.
 *
 * The divider renders immediately after the row whose id matches
 * `afterMessageId`. It is rendered inside the matching row's wrapper so
 * `useVirtualizer.measureElement` accounts for its height automatically;
 * no separate row index is needed and no row is hidden behind virtualization.
 */
export interface RoundMarker {
  /** Insert the divider after the row with this id (any row.id, message or work). */
  afterMessageId: string;
  round: number;
  verdict: RoundVerdict;
  /** Optional extra label suffix (e.g. "synthesis", "round-2"). */
  label?: string;
}

export interface MessagesTimelineProps {
  messages: ChatMessage[];
  workLog: WorkLogEntry[];
  streaming: boolean;
  roundMarkers?: ReadonlyArray<RoundMarker>;
  failedMessages?: FailedMessage[];
  onRetryFailed?: (failedId: string, text: string) => void;
  onDiscardFailed?: (failedId: string) => void;
  onConfirmCommand?: (messageId: string, typedText?: string) => Promise<void>;
  proposedPlan?: ProposedPlan;
  /** PAN-3113 — live blocking choice menu parsed from this conversation's pane. */
  paneChoice?: PendingPaneChoice | null;
  /** PAN-6057 — a transcript or pane-text usage-limit hold of this session (pane-menu holds use paneChoice). */
  usageLimitEntry?: UsageLimitHoldEntry | null;
  /** PAN-3113 — choices the operator answered from the dashboard this mount. */
  answeredPaneChoices?: ReadonlyArray<AnsweredPaneChoice>;
  /** PAN-3113 — record a dashboard-answered pane choice (signature + label). */
  onPaneChoiceAnswered?: (signature: string, label: string) => void;
  /** PAN-3113 — switch the panel to terminal mode ("Open terminal" on the card). */
  onOpenTerminal?: () => void;
  compactBoundaries?: CompactBoundary[];
  compacting?: boolean;
  conversationName?: string;
  cwd?: string;
  issueId?: string | null;
  /** PAN-5353 — a queued optimistic bubble may offer Send now. */
  sendNowAvailable?: boolean;
  agentId?: string;
  subagentByToolUseId?: ReadonlyMap<string, SubagentSummary>;
  onOpenSubagent?: (toolUseId: string) => void;
  /** PAN-5295: turn cards keyed by each user turn's last assistant message id. */
  turnChangesByAssistantMessageId?: ReadonlyMap<string, TurnChanges>;
  /** When true, pure tool-call work groups are collapsed to a single muted line. */
  hideToolCalls?: boolean;
  /** Current working phase — drives the working indicator icon. */
  workingPhase?: WorkingPhase;
  /** Message target requested by palette conversation search. */
  targetMessageId?: string;
  targetMessageIndex?: number;
  targetMessageNonce?: number;
  /** Called after a requested target message has been scrolled into view. */
  onTargetMessageHandled?: () => void;
  /** PAN-4498 — main conversation timeline only: role icons bookmark messages. */
  bookmarksEnabled?: boolean;
  /** PAN-7204 — main timeline only: message bars in the left margin. */
  messageBarsEnabled?: boolean;
  /** PAN-4642 — main timeline only: selected message text can be cited into the composer. */
  citationsEnabled?: boolean;
  /** PAN-5852 — main timeline only: user rows offer Edit from here. */
  editFromHereEnabled?: boolean;
  /** PAN-5852 — main timeline only: finished turns offer Fork from this response. */
  forkFromHereEnabled?: boolean;
  /** PAN-4558 — older history state: more rows exist before the first loaded row. */
  history?: { hasOlder: boolean; loadingOlder: boolean; loadedOlder?: boolean; bounded?: boolean; transcript?: string | undefined; pagePath?: string | null };
  /** PAN-4558 — load the next older page (scroll near the top). */
  onLoadOlder?: () => void;
  /** PAN-4558 — load older rows until the target is loaded; resolves false when it is not in the transcript. */
  onLoadOlderUntil?: (target: string | JumpTarget) => Promise<boolean>;
}
