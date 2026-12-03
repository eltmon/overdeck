/**
 * PAN-5856: the usage-limit hold Needs-you row — one line per held session
 * with its status, the run line, Resume all now and Stop, and a post error.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { UsageLimitHoldEntry, UsageLimitHoldRun, UsageLimitHoldSnapshot } from '@overdeck/contracts';

import { UsageLimitHoldCard } from '../UsageLimitHoldCard';
import { formatResetTime } from '../../lib/usageLimitHold';
import type { Decision } from '../../lib/useDecisions';

const RESET = '2026-12-07T01:00:00.000Z';

function entry(id: string, overrides: Partial<UsageLimitHoldEntry> = {}): UsageLimitHoldEntry {
  return {
    id,
    kind: 'agent',
    session: id,
    label: id,
    issueId: null,
    role: 'work',
    resumeMode: 'auto',
    window: 'weekly',
    headline: "You've hit your weekly limit · resets Dec 6, 8pm (America/New_York)",
    resetsAt: RESET,
    resetsAtText: 'Dec 6, 8pm (America/New_York)',
    resetSource: 'quota-limits',
    since: '2026-12-02T21:00:00.000Z',
    state: 'blocked',
    lastError: null,
    ...overrides,
  };
}

function runOf(overrides: Partial<UsageLimitHoldRun> = {}): UsageLimitHoldRun {
  return {
    trigger: 'operator',
    state: 'running',
    startedAt: '2026-12-02T22:00:00.000Z',
    finishedAt: null,
    current: null,
    waitingForPressure: false,
    total: 2,
    results: [],
    ...overrides,
  };
}

function renderCard(snapshot: Partial<UsageLimitHoldSnapshot>) {
  const full: UsageLimitHoldSnapshot = { entries: [], run: null, autoResumeEnabled: true, ...snapshot };
  const decision: Decision = {
    id: 'usage-limit-hold',
    source: 'agent',
    label: `${full.entries.length} agents stopped on the weekly usage limit`,
    kinds: ['usageLimit'],
    since: '2026-12-02T21:00:00.000Z',
    blocking: true,
    usageLimitHold: full,
  };
  return render(<UsageLimitHoldCard decision={decision} />);
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn(async () => new Response('{}', { status: 202 }));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('UsageLimitHoldCard', () => {
  it('shows one line per held session with its status', () => {
    renderCard({
      entries: [
        entry('agent-auto', { label: 'PAN-1 work' }),
        entry('agent-unknown', { label: 'PAN-2 work', resetsAt: null }),
        entry('myn', { kind: 'conversation', session: 'conv-myn', label: 'MYN coordinator', resumeMode: 'operator', role: null }),
        entry('agent-answering', { label: 'PAN-3 plan', state: 'answering' }),
        entry('agent-owed', { label: 'PAN-4 review', state: 'message-owed' }),
        entry('agent-failed', { label: 'PAN-5 work', state: 'failed', lastError: 'may have been delivered; not re-sent: timeout' }),
      ],
    });

    expect(screen.getByText('Usage limit')).toBeTruthy();
    expect(screen.getAllByTestId('usage-limit-hold-entry').map((line) => line.textContent)).toEqual([
      `PAN-1 work Resumes automatically at ${formatResetTime(RESET)}`,
      'PAN-2 work Resumes when you press Resume all',
      'MYN coordinator Waits for you',
      'PAN-3 plan Answering the menu…',
      'PAN-4 review Menu answered; continue message not delivered yet',
      'PAN-5 work Could not resume: may have been delivered; not re-sent: timeout',
    ]);
  });

  it('posts Resume all now', async () => {
    renderCard({ entries: [entry('agent-a')] });
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Resume all now' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/usage-limit-hold/resume-all', { method: 'POST' }));
  });

  it('shows Stop only while a run runs, and posts it', async () => {
    renderCard({ entries: [entry('agent-a'), entry('agent-b')], run: runOf({ current: 'agent-a' }) });
    expect((screen.getByRole('button', { name: 'Resume all now' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('usage-limit-hold-run').textContent).toBe('Resuming agent-a (1 of 2).');

    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/usage-limit-hold/stop', { method: 'POST' }));
  });

  it('shows the pressure wait in the run line', () => {
    renderCard({ entries: [entry('agent-a')], run: runOf({ waitingForPressure: true }) });
    expect(screen.getByTestId('usage-limit-hold-run').textContent)
      .toBe('Waiting for memory and CPU pressure to fall before the next resume.');
  });

  it('says when automatic resume is off', () => {
    renderCard({ entries: [entry('agent-a')], autoResumeEnabled: false });
    expect(screen.getByTestId('usage-limit-hold-run').textContent).toBe('Automatic resume is off.');
  });

  it('shows the error a post returns', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ error: 'Resume all is already running' }), { status: 409 }));
    renderCard({ entries: [entry('agent-a')] });

    fireEvent.click(screen.getByRole('button', { name: 'Resume all now' }));

    expect((await screen.findByRole('alert')).textContent).toBe('Resume all is already running');
  });
});
