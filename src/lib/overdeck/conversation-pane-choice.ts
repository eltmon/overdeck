/**
 * PAN-3113 — surface blocking numbered-choice menus in claude-code
 * conversation panes (the session-resume gate is the driving case) as
 * actionable pending input, and answer them from the dashboard.
 *
 * Detection is request-driven, not a patrol: the pending-input feed already
 * polls every few seconds, so detection rides that cycle — when the menu
 * disappears (answered from the dashboard OR directly in the terminal) the
 * next poll simply stops reporting it. No server-side state machine, no
 * stale records.
 *
 * PAN-3228 extracts the session-scoped capture, signature verification, and
 * keystroke delivery into session-pane-choice.ts so agents and conversations
 * share one safe answer path.
 *
 * Detection parses the screen the polled permission read already took
 * (`readConversationPermission`, strict per PAN-5169), so it costs no pane
 * read of its own on either backend. The answer reads and keys the pane
 * through the host's terminal backend: Herdr `pane.send_keys` on a Herdr host,
 * tmux otherwise (PAN-5681). Claude Code's usage-limit menu is one of these
 * menus; `usageLimit` on the result names it.
 */
import {
  getConversationById,
  getConversationByName,
  getConversationByTmuxSession,
  type LegacyConversation as Conversation,
} from './conversations.js';
import { clearedConversationRefusal, isSupersededConversation } from './conversation-clear-chain.js';
import { getHarnessBehavior } from '../runtimes/behavior.js';
import {
  answerSessionPaneChoice,
  paneChoiceFromText,
  type PendingPaneChoice,
  type SessionPaneChoiceDeps,
} from '../session-pane-choice.js';

export type { PendingPaneChoice, PendingPaneChoiceOption } from '../session-pane-choice.js';

function isClaudeCodeConversation(conv: Conversation): boolean {
  return getHarnessBehavior(conv.harness).transcriptKind === 'claude-jsonl';
}

/**
 * The blocking numbered-choice menu on a Claude Code conversation's screen, or
 * null. `paneText` is the screen a caller already read (null when it could
 * not be read); this never reads the pane itself.
 */
export function claudeConversationPaneChoice(
  conv: Conversation,
  paneText: string | null,
): PendingPaneChoice | null {
  if (!isClaudeCodeConversation(conv) || paneText === null) return null;
  return paneChoiceFromText(paneText);
}

/**
 * POST /api/conversations/:id/pane-choice — resolve a conversation and delegate
 * its live pane menu to the shared session-scoped answer core.
 */
export async function handleConversationPaneChoiceAnswer(
  rawId: string,
  body: Record<string, unknown>,
  deps: SessionPaneChoiceDeps = {},
): Promise<{ body: Record<string, unknown>; status?: number }> {
  try {
    const selectedIndex = Number(body['selectedIndex']);
    const signature = typeof body['signature'] === 'string' ? body['signature'] : '';
    if (!Number.isInteger(selectedIndex) || selectedIndex < 0 || selectedIndex > 8) {
      return { body: { error: 'selectedIndex must be an integer 0-8' }, status: 400 };
    }
    if (!signature) {
      return { body: { error: 'signature is required' }, status: 400 };
    }
    const numericId = Number(rawId);
    const conv = !Number.isNaN(numericId) && /^\d+$/.test(rawId)
      ? getConversationById(numericId)
      : getConversationByName(rawId) ?? getConversationByTmuxSession(rawId); // `pan answer` knows the session name
    if (!conv) {
      return { body: { error: 'Conversation not found' }, status: 404 };
    }
    if (!isClaudeCodeConversation(conv)) {
      return { body: { error: 'Not a Claude Code conversation' }, status: 400 };
    }
    // PAN-4485: a superseded /clear row answers nothing; its chain head does.
    if (isSupersededConversation(conv)) return { body: clearedConversationRefusal(conv), status: 409 };

    return answerSessionPaneChoice(conv.tmuxSession, { ...body, selectedIndex, signature }, deps);
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error('[conversations] pane-choice answer failed:', msg);
    return { body: { error: 'Internal server error' }, status: 500 };
  }
}
