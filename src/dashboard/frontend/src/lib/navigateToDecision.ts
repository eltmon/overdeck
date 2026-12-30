/**
 * navigateToDecisionSubject — the one way a "needs you" surface sends the
 * operator to whatever is waiting on them.
 *
 * A pending decision lives in one of two planes and each has its own route: an
 * agent is reached through its issue (`/issues/:id`, which `openIssueAddress`
 * opens in the issue drawer), a conversation through `/conv/:name`, with
 * pushState plus a synthetic popstate, which App's onPopState already owns. So
 * any surface can call this without threading callbacks down from App.
 *
 * PAN-3276: this used to live inside DecisionsIndicator, so only the decisions
 * popover could navigate. The "Needs you" list in the session-feed sidebar just
 * called `requestReopen`, which is a no-op for the kinds that carry no dialog
 * payload (a question typed into the terminal, a permission prompt) — clicking
 * those rows appeared to do nothing at all and the operator had to go hunt for
 * the session by hand.
 *
 * PAN-6014: a permission prompt opens the subject's conversation view — `/conv`
 * for a conversation, the issue drawer's per-agent Conversation | Terminal
 * session for an agent — in terminal mode when `permissionView` says the
 * prompt can't be answered from the inline card. `openPendingInputSubject` is
 * the one opener every Needs-you list uses.
 */
import { useAskUserQuestionUiStore } from './askUserQuestionUiStore';
import { useConversationViewRequest } from './conversationViewRequest';
import { openIssueAddress } from './openIssue';
import { useTerminalFocusRequest } from './terminalFocusRequest';
import type { PermissionPromptView } from './permissionPromptView';
import type { PendingInputSource } from './store';

/** The minimum a subject must expose to be navigable. `Decision` and the row shapes both satisfy it. */
export interface DecisionSubjectTarget {
  id: string;
  source: PendingInputSource;
  issueId?: string;
  // PAN-4466: send a conversation straight to its terminal view. For an agent,
  // open its issue drawer on the Terminal tab with this agent selected.
  view?: 'terminal';
  /** PAN-6014: a pending permission prompt answered in the terminal opens the terminal view. */
  permissionView?: PermissionPromptView;
}

/** The path a subject resolves to, or null when there is nowhere to send the operator. */
export function decisionSubjectPath(target: DecisionSubjectTarget): string | null {
  const view = target.view ?? (target.permissionView === 'terminal' ? 'terminal' : undefined);
  if (target.source === 'conversation') {
    // PAN-4651: a linked machine's conversation keeps its `/conv/@<env>/<name>` form.
    const linked = /^@([^/]+)\/([^/]+)$/.exec(target.id);
    const path = linked ? `/conv/@${encodeURIComponent(linked[1]!)}/${encodeURIComponent(linked[2]!)}` : `/conv/${encodeURIComponent(target.id)}`;
    return view === 'terminal' ? `${path}?view=terminal` : path;
  }
  if (!target.issueId) return null;
  const path = `/issues/${encodeURIComponent(target.issueId)}`;
  return view === 'terminal' ? `${path}?tab=terminal&agent=${encodeURIComponent(target.id)}` : path;
}

export function navigateToDecisionSubject(target: DecisionSubjectTarget): void {
  const path = decisionSubjectPath(target);
  if (!path) return;
  // PAN-6014: a terminal opened for the operator takes focus, so arrows + Enter reach the prompt.
  if (target.view === 'terminal' || target.permissionView === 'terminal') useTerminalFocusRequest.getState().request(target.id);
  // PAN-6195: a prompt the card can show lands on the card, even in a pane left in Terminal mode.
  if (target.source === 'conversation' && target.permissionView === 'inline' && target.view !== 'terminal') {
    useConversationViewRequest.getState().request(target.id);
  }
  if (openIssueAddress(path)) return;
  if (window.location.pathname + window.location.search !== path) window.history.pushState({}, '', path);
  window.dispatchEvent(new PopStateEvent('popstate'));
}

/** What `openPendingInputSubject` needs from a pending-input subject or decision. */
export interface PendingInputOpenTarget {
  agentId: string;
  source: PendingInputSource;
  issueId?: string;
  kinds: ReadonlyArray<string>;
  permissionView?: PermissionPromptView;
  pendingAskUserQuestion?: unknown;
  pendingProposedPlan?: unknown;
}

/**
 * Open a Needs-you subject. A wait that is only a permission prompt goes
 * straight to its conversation view (terminal mode when `permissionView` says
 * so): the answer lives there, so there is no dialog to reopen. Any other wait
 * navigates and then asks App to reopen its question or plan dialog.
 */
export function openPendingInputSubject(subject: PendingInputOpenTarget): void {
  const target: DecisionSubjectTarget = {
    id: subject.agentId,
    source: subject.source,
    ...(subject.issueId ? { issueId: subject.issueId } : {}),
    ...(subject.permissionView ? { permissionView: subject.permissionView } : {}),
  };
  const permissionOnly =
    subject.permissionView !== undefined && subject.pendingAskUserQuestion == null && subject.pendingProposedPlan == null;
  navigateToDecisionSubject(target);
  if (!permissionOnly) useAskUserQuestionUiStore.getState().requestReopen(subject.agentId);
}
