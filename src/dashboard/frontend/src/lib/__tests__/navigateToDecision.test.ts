/**
 * PAN-4466 — decisionSubjectPath carries an optional terminal view for a
 * conversation target, and navigateToDecisionSubject pushes a new history
 * entry when only the query string changes (chat view -> terminal view on
 * an already-open conversation pane).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { decisionSubjectPath, navigateToDecisionSubject, openPendingInputSubject } from '../navigateToDecision';
import { useAskUserQuestionUiStore } from '../askUserQuestionUiStore';
import { useConversationViewRequest } from '../conversationViewRequest';
import { FOCUS_REQUEST_TTL_MS, onTerminalFocusRequest, useTerminalFocusRequest } from '../terminalFocusRequest';

describe('decisionSubjectPath', () => {
  it('returns /conv/<id>?view=terminal for a conversation target with view terminal', () => {
    expect(decisionSubjectPath({ id: 'c1', source: 'conversation', view: 'terminal' })).toBe('/conv/c1?view=terminal');
  });

  it('returns /conv/<id> for a conversation target without view', () => {
    expect(decisionSubjectPath({ id: 'c1', source: 'conversation' })).toBe('/conv/c1');
  });

  it('returns the issue drawer terminal tab with the agent selected for an agent target with view terminal', () => {
    expect(decisionSubjectPath({ id: 'agent-pan-1', source: 'agent', issueId: 'PAN-1', view: 'terminal' }))
      .toBe('/issues/PAN-1?tab=terminal&agent=agent-pan-1');
  });

  it('returns /issues/<id> for an agent target without view', () => {
    expect(decisionSubjectPath({ id: 'a1', source: 'agent', issueId: 'PAN-1' })).toBe('/issues/PAN-1');
  });

  // PAN-6014: a permission prompt opens the conversation view, terminal mode when the card can't show it.
  it('opens a terminal-view permission in the conversation terminal', () => {
    expect(decisionSubjectPath({ id: 'c1', source: 'conversation', permissionView: 'terminal' })).toBe('/conv/c1?view=terminal');
  });

  it('opens an inline permission in the conversation view', () => {
    expect(decisionSubjectPath({ id: 'c1', source: 'conversation', permissionView: 'inline' })).toBe('/conv/c1');
  });

  it("opens an agent's permission prompt in its session terminal", () => {
    expect(decisionSubjectPath({ id: 'planning-pan-6010', source: 'agent', issueId: 'PAN-6010', permissionView: 'terminal' }))
      .toBe('/issues/PAN-6010?tab=terminal&agent=planning-pan-6010');
  });
});

describe('openPendingInputSubject (PAN-6014)', () => {
  beforeEach(() => {
    window.history.pushState({}, '', '/');
    useAskUserQuestionUiStore.setState({ reopenId: null, reopenNonce: 0 });
  });

  afterEach(() => {
    window.history.pushState({}, '', '/');
  });

  it('sends an agent permission prompt to its session terminal and reopens no dialog', () => {
    openPendingInputSubject({ agentId: 'planning-pan-6010', source: 'agent', issueId: 'PAN-6010', kinds: ['permissionRequest'], permissionView: 'terminal' });
    expect(window.location.pathname + window.location.search).toBe('/issues/PAN-6010?tab=terminal&agent=planning-pan-6010');
    expect(useAskUserQuestionUiStore.getState().reopenNonce).toBe(0);
  });

  it('asks the terminal it opens to take focus, and only that one', () => {
    useTerminalFocusRequest.setState({ key: null });
    openPendingInputSubject({ agentId: 'c1', source: 'conversation', kinds: ['permissionRequest'], permissionView: 'inline' });
    expect(useTerminalFocusRequest.getState().key).toBeNull();
    openPendingInputSubject({ agentId: 'c1', source: 'conversation', kinds: ['permissionRequest'], permissionView: 'terminal' });
    expect(useTerminalFocusRequest.getState().consume('other')).toBe(false);
    expect(useTerminalFocusRequest.getState().consume('c1')).toBe(true);
    expect(useTerminalFocusRequest.getState().key).toBeNull();
  });

  it('sends a long conversation prompt to the conversation terminal', () => {
    openPendingInputSubject({ agentId: 'c1', source: 'conversation', kinds: ['permissionRequest'], permissionView: 'terminal' });
    expect(window.location.pathname + window.location.search).toBe('/conv/c1?view=terminal');
    expect(useAskUserQuestionUiStore.getState().reopenNonce).toBe(0);
  });

  it('sends a short conversation prompt to the conversation view, where its card answers it', () => {
    openPendingInputSubject({ agentId: 'c1', source: 'conversation', kinds: ['permissionRequest'], permissionView: 'inline' });
    expect(window.location.pathname + window.location.search).toBe('/conv/c1');
    expect(useAskUserQuestionUiStore.getState().reopenNonce).toBe(0);
  });

  it('still reopens the dialog for a question', () => {
    openPendingInputSubject({
      agentId: 'c1',
      source: 'conversation',
      kinds: ['askUserQuestion'],
      pendingAskUserQuestion: { toolUseId: 't1' },
    });
    expect(window.location.pathname).toBe('/conv/c1');
    expect(useAskUserQuestionUiStore.getState().reopenId).toBe('c1');
  });
});

describe('navigateToDecisionSubject', () => {
  beforeEach(() => {
    window.history.pushState({}, '', '/conv/c1');
    useConversationViewRequest.setState({ name: null, at: 0 });
  });

  afterEach(() => {
    window.history.pushState({}, '', '/');
    vi.restoreAllMocks();
  });

  it('pushes a new history entry when only the search differs', () => {
    const pushState = vi.spyOn(window.history, 'pushState');
    navigateToDecisionSubject({ id: 'c1', source: 'conversation', view: 'terminal' });
    expect(pushState).toHaveBeenCalledWith({}, '', '/conv/c1?view=terminal');
    expect(window.location.pathname + window.location.search).toBe('/conv/c1?view=terminal');
  });

  it('dispatches a synthetic popstate even when the path is unchanged', () => {
    const dispatch = vi.spyOn(window, 'dispatchEvent');
    navigateToDecisionSubject({ id: 'c1', source: 'conversation' });
    expect(dispatch).toHaveBeenCalledWith(expect.any(PopStateEvent));
  });

  // PAN-6195: a prompt the card can show lands on the card, even in a pane left in Terminal mode.
  it('records a conversation view request for an inline conversation permission', () => {
    navigateToDecisionSubject({ id: 'c1', source: 'conversation', permissionView: 'inline' });
    expect(useConversationViewRequest.getState().name).toBe('c1');
  });

  it('records no conversation view request for a terminal-view permission', () => {
    navigateToDecisionSubject({ id: 'c1', source: 'conversation', permissionView: 'terminal' });
    expect(useConversationViewRequest.getState().name).toBeNull();
  });

  it('records no conversation view request for an agent target', () => {
    navigateToDecisionSubject({ id: 'a1', source: 'agent', issueId: 'PAN-1', permissionView: 'inline' });
    expect(useConversationViewRequest.getState().name).toBeNull();
  });
});

describe('terminal focus request (PAN-6014)', () => {
  afterEach(() => {
    vi.useRealTimers();
    useTerminalFocusRequest.setState({ key: null, at: 0 });
  });

  it('expires, so a later reconnect snapshot cannot take focus', () => {
    vi.useFakeTimers();
    useTerminalFocusRequest.getState().request('c1');
    vi.advanceTimersByTime(FOCUS_REQUEST_TTL_MS + 1);
    expect(useTerminalFocusRequest.getState().consume('c1')).toBe(false);
    expect(useTerminalFocusRequest.getState().key).toBeNull();
  });

  it('focuses a terminal that is already live at once', () => {
    const focus = vi.fn();
    const stop = onTerminalFocusRequest(() => 'c1', () => true, focus);
    useTerminalFocusRequest.getState().request('c2');
    expect(focus).not.toHaveBeenCalled();
    useTerminalFocusRequest.getState().request('c1');
    expect(focus).toHaveBeenCalledTimes(1);
    expect(useTerminalFocusRequest.getState().key).toBeNull();
    stop();
  });
});
