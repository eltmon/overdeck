/** PAN-6057 WI-13: the usage-limit card for a transcript or pane-text hold. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { UsageLimitHoldEntry } from '@overdeck/contracts';
import { UsageLimitReachedCard } from '../UsageLimitReachedCard';

const NOW = Date.parse('2026-12-05T12:00:00.000Z');

function entry(overrides: Partial<UsageLimitHoldEntry> = {}): UsageLimitHoldEntry {
  return {
    id: 'spark', kind: 'conversation', session: 'conv-spark', label: 'Spark run', issueId: null, role: null,
    resumeMode: 'auto', window: 'session', headline: 'Codex usage limit reached',
    resetsAt: '2026-12-05T14:30:00.000Z', resetsAtText: null, resetSource: 'rollout-rate-limits',
    since: '2026-12-05T11:50:00.000Z', state: 'blocked', detection: 'transcript', harness: 'codex', provider: 'codex',
    message: "You've hit your usage limit for GPT-5.3-Codex-Spark. Switch to another model now, or try again at 2:48 PM.",
    variant: null,
    ...overrides,
  };
}

function renderCard(node: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  fetchMock = vi.fn(async () => Response.json({ ok: true }));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('UsageLimitReachedCard (PAN-6057)', () => {
  it('shows the provider, window, reset clock and countdown (limit-card.ac1)', () => {
    renderCard(<UsageLimitReachedCard entry={entry()} />);
    expect(screen.getByText('Usage limit reached')).toBeInTheDocument();
    const body = screen.getByTestId('usage-limit-reached-body');
    expect(body).toHaveTextContent(/^Codex · 5-hour limit · Resets at \d{1,2}:\d{2} [AP]M \(in 2h 30m\)$/);
    expect(screen.getByTestId('usage-limit-auto-continue')).toHaveTextContent(/Auto-continue is on · Overdeck will continue this conversation at/);
    expect(screen.getByRole('button', { name: 'Resume now' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Snooze until reset' })).toBeInTheDocument();
  });

  it('says the reset is unknown, enables Resume now and hides Snooze (limit-card.ac2)', () => {
    renderCard(<UsageLimitReachedCard entry={entry({ resetsAt: null })} />);
    expect(screen.getByTestId('usage-limit-reached-body')).toHaveTextContent('Reset time unknown.');
    expect(screen.getByRole('button', { name: 'Resume now' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Snooze until reset' })).toBeNull();
    expect(screen.getByTestId('usage-limit-auto-continue')).toHaveTextContent('Auto-continue needs a reset time');
  });

  it('cancels auto-continue for this entry (limit-card.ac3)', async () => {
    renderCard(<UsageLimitReachedCard entry={entry()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.getByTestId('usage-limit-auto-continue')).toHaveTextContent('Auto-continue is off · Turn on'));
    const call = fetchMock.mock.calls.find(([url]) => url === '/api/usage-limit-hold/spark/auto-continue');
    expect(call?.[1]).toMatchObject({ method: 'POST', body: JSON.stringify({ enabled: false }) });
  });

  it('copies the provider error (limit-card.ac4)', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    renderCard(<UsageLimitReachedCard entry={entry()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Copy error' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(entry().message));
  });

  it('resumes now once the reset has passed', async () => {
    renderCard(<UsageLimitReachedCard entry={entry({ resetsAt: '2026-12-05T11:00:00.000Z' })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Resume now' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/usage-limit-hold/spark/resume', expect.objectContaining({ method: 'POST' })));
  });

  // PAN-6057 WI-15
  it('explains a ChatGPT workspace cap and copies a request for the admin (limit-card-chatgpt.ac1, ac2)', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    renderCard(<UsageLimitReachedCard entry={entry({ variant: 'workspace-cap' })} />);
    expect(screen.getByText('ChatGPT usage limit reached')).toBeInTheDocument();
    expect(screen.getByTestId('usage-limit-variant')).toHaveTextContent("You've reached your workspace's limit for using your ChatGPT plan in other apps.");
    fireEvent.click(screen.getByRole('button', { name: 'Copy request for admin' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(
      "Please raise our ChatGPT workspace's limit for using the plan in other apps (Codex). I hit it on Dec 5, 2026.",
    ));
  });

  it('says ChatGPT credits are used up and links to Manage usage (limit-card-chatgpt.ac3)', () => {
    renderCard(<UsageLimitReachedCard entry={entry({ variant: 'credits-depleted' })} />);
    expect(screen.getByTestId('usage-limit-variant')).toHaveTextContent('Your ChatGPT credits are used up.');
    expect(screen.getByRole('link', { name: /Manage usage/ })).toHaveAttribute('href', 'https://chatgpt.com/#settings/Usage');
    expect(screen.queryByRole('button', { name: 'Copy request for admin' })).toBeNull();
  });
});
