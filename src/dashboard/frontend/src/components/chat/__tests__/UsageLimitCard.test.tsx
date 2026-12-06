/**
 * PAN-5681 — the usage-limit menu in the conversation view: the limit
 * message, the reset time, and one button per option that answers in one
 * click through the signature-checked pane-choice endpoint.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { PaneChoiceCard } from '../messagesTimeline/PaneChoiceCard';
import type { PendingPaneChoice } from '../../../lib/paneChoice';

vi.mock('../../../lib/paneChoice', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/paneChoice')>();
  return { ...actual, answerConversationPaneChoice: vi.fn() };
});

import { answerConversationPaneChoice } from '../../../lib/paneChoice';
import type { UsageLimitHoldEntry } from '@overdeck/contracts';

// PAN-6057: the card reads the usage-limit hold for its actions row; no network in these tests.
const hold = vi.hoisted(() => ({ entry: null as UsageLimitHoldEntry | null }));
vi.mock('../../../lib/useUsageLimitHoldEntry', () => ({ useConversationUsageLimitEntry: () => hold.entry }));

const HEADLINE = "You've hit your weekly limit · resets Dec 3, 2pm (America/New_York)";

const LIMIT: PendingPaneChoice = {
  signature: 'sig-usage-limit',
  title: HEADLINE,
  contextLines: [HEADLINE, 'What do you want to do?'],
  options: [
    { number: 1, label: 'Stop and wait for limit to reset', recommended: false },
    { number: 2, label: 'Wait here, then continue automatically at Dec 3, 2pm', recommended: false },
    { number: 3, label: 'Switch to usage credits', recommended: false },
  ],
  selectedIndex: 0,
  footerHint: 'Enter to confirm · Esc to cancel',
  confidence: 'high',
  usageLimit: { headline: HEADLINE, resetsAt: 'Dec 3, 2pm (America/New_York)' },
};

function renderWithQuery(node: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('PaneChoiceCard — usage-limit menu', () => {
  it('shows the limit message, the reset time, and the three choices as buttons', () => {
    const { container } = renderWithQuery(<PaneChoiceCard choice={LIMIT} conversationName="conv-flywheel" />);
    expect(container.querySelector('[data-component="usage-limit-card"]')).toBeTruthy();
    expect(screen.getByText('Usage limit')).toBeTruthy();
    expect(screen.getByText("You've hit your weekly limit")).toBeTruthy();
    expect(screen.getByTestId('usage-limit-resets').textContent).toBe('Dec 3, 2pm (America/New_York)');
    for (const option of LIMIT.options) {
      expect(screen.getByRole('button', { name: new RegExp(option.label.replace(/[.,]/g, '.')) })).toBeTruthy();
    }
    expect(screen.queryByText('Recommended')).toBeNull();
    expect(screen.queryByText('Send answer')).toBeNull();
  });

  it('answers with one click on a choice and flips to the answered row', async () => {
    vi.mocked(answerConversationPaneChoice).mockResolvedValue({
      ok: true,
      answeredLabel: 'Wait here, then continue automatically at Dec 3, 2pm',
    });
    const onAnswered = vi.fn();
    renderWithQuery(<PaneChoiceCard choice={LIMIT} conversationName="conv-flywheel" onAnswered={onAnswered} />);

    fireEvent.click(screen.getByRole('button', { name: /Wait here, then continue automatically/ }));

    await waitFor(() => expect(screen.getByText('Answered')).toBeTruthy());
    expect(answerConversationPaneChoice).toHaveBeenCalledWith('conv-flywheel', 1, 'sig-usage-limit');
    expect(onAnswered).toHaveBeenCalledWith('sig-usage-limit', 'Wait here, then continue automatically at Dec 3, 2pm');
  });

  it('shows the server refusal and keeps the choices', async () => {
    vi.mocked(answerConversationPaneChoice).mockResolvedValue({
      ok: false,
      error: 'The choice menu is no longer on screen',
      code: 'menu-gone',
    });
    renderWithQuery(<PaneChoiceCard choice={LIMIT} conversationName="conv-flywheel" />);
    fireEvent.click(screen.getByRole('button', { name: /Stop and wait/ }));
    await waitFor(() => expect(screen.getByText('The choice menu is no longer on screen')).toBeTruthy());
    expect(screen.getByRole('button', { name: /Switch to usage credits/ })).toBeTruthy();
  });

  it('omits the reset sentence when the pane shows no reset time', () => {
    const noReset = { ...LIMIT, usageLimit: { headline: "You've hit your weekly limit", resetsAt: null } };
    renderWithQuery(<PaneChoiceCard choice={noReset} conversationName="conv-flywheel" />);
    expect(screen.queryByTestId('usage-limit-resets')).toBeNull();
    expect(screen.getByText(/The session is paused until you pick/)).toBeTruthy();
  });

  // PAN-6057 WI-13: the hold's actions row under Claude Code's menu, without Resume now.
  it('shows the hold actions under the menu when the hold has the session', () => {
    hold.entry = {
      id: 'conv-x', kind: 'conversation', session: 'conv-conv-x', label: 'X', issueId: null, role: null, resumeMode: 'auto',
      window: 'weekly', headline: HEADLINE, resetsAt: '2099-12-03T19:00:00.000Z', resetsAtText: 'Dec 3, 2pm', resetSource: 'pane-text',
      since: '2026-12-02T21:00:00.000Z', state: 'blocked',
    };
    try {
      renderWithQuery(<PaneChoiceCard choice={LIMIT} conversationName="conv-x" />);
      expect(screen.getByTestId('usage-limit-actions')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Copy error' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Resume now' })).toBeNull();
    } finally {
      hold.entry = null;
    }
  });
});
