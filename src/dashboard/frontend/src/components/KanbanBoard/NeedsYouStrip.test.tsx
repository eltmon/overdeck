/**
 * PAN-4399 — the "Start work" Needs-you card names the reason a gave-up
 * post-planning auto-start never produced a work agent, instead of the
 * generic "Plan ready" label a plan simply awaiting its first start gets.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../DialogProvider', () => ({
  useAlert: () => vi.fn(),
  useConfirm: () => vi.fn(async () => true),
}));

const mockUseNeedsYouItems = vi.fn();
vi.mock('../../lib/selectors/needsYou', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/selectors/needsYou')>()),
  useNeedsYouItems: () => mockUseNeedsYouItems(),
}));

import { NeedsYouRow, NeedsYouStrip } from './NeedsYouStrip';
import { deriveSimpleIssue } from '../../lib/simple/derive';
import { seedDashboardStore } from '../../test-utils/renderCounter';
import { useDashboardStore } from '../../lib/store';
import type { NeedsYouItem } from '../../lib/selectors/needsYou';
import type { DerivedIssueState, Issue } from '../../types';
import { INITIAL_READ_MODEL_STATE } from '@overdeck/contracts';

function makeIssue(overrides: Partial<Issue> = {}): Issue {
  return {
    id: 'PAN-4399',
    identifier: 'PAN-4399',
    title: 'Post-planning auto-spawn fails silently',
    status: 'In Progress',
    priority: 2,
    labels: [],
    url: '',
    state: 'in_progress',
    ...overrides,
  } as Issue;
}

function renderRow(derived: DerivedIssueState) {
  const item = deriveSimpleIssue(makeIssue(), [], derived, []);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <NeedsYouRow item={item} kind="start-work" onOpen={() => {}} />
    </QueryClientProvider>,
  );
}

describe('NeedsYouRow — work-not-started (PAN-4399)', () => {
  it('shows "Work agent not started", the recorded error, and an enabled Start work button', () => {
    renderRow({
      issueId: 'PAN-4399',
      state: 'working',
      attention: 'work-not-started',
      workStart: { status: 'not-started', at: '2026-09-29T10:00:00.000Z', error: 'spawn guardrails still refused the work agent' },
    });

    expect(screen.getByText('Work agent not started')).toBeInTheDocument();
    expect(screen.getByText('spawn guardrails still refused the work agent')).toBeInTheDocument();
    const button = screen.getByRole('button', { name: 'Start work' });
    expect(button).toBeEnabled();
  });

  it('falls back to the ordinary "Plan ready" label when there is no workStartError', () => {
    renderRow({ issueId: 'PAN-4399', state: 'planned' });

    expect(screen.getByText('Plan ready')).toBeInTheDocument();
    expect(screen.queryByText('Work agent not started')).toBeNull();
  });
});

describe('NeedsYouStrip — Flywheel item opens through item.open() (PAN-5684)', () => {
  afterEach(() => {
    useDashboardStore.setState({ ...INITIAL_READ_MODEL_STATE });
    vi.clearAllMocks();
  });

  it("renders a Flywheel item with issueId as the generic item card, and Open calls the item's open mock", () => {
    const openMock = vi.fn();
    const flyItem: NeedsYouItem = {
      key: 'flywheel:decide-x',
      kind: 'flywheel',
      title: 'PAN-1',
      ask: 'decide X',
      open: openMock,
      issueId: 'PAN-1',
      target: 'https://example.com/x',
    };
    mockUseNeedsYouItems.mockReturnValue([flyItem]);
    seedDashboardStore({
      ...INITIAL_READ_MODEL_STATE,
      issuesRaw: [makeIssue({ identifier: 'PAN-1', id: 'PAN-1' })],
      derivedIssueStateByIssueId: { 'PAN-1': { issueId: 'PAN-1', state: 'working', attention: 'needs-you' } as DerivedIssueState },
    } as Parameters<typeof seedDashboardStore>[0]);

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <NeedsYouStrip onOpenIssue={vi.fn()} />
      </QueryClientProvider>,
    );

    expect(screen.getByText('decide X')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    expect(openMock).toHaveBeenCalledTimes(1);
  });
});
