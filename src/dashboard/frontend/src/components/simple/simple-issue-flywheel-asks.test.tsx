/**
 * PAN-5684 — SimpleIssuePage renders IssueFlywheelAsks above the steps track.
 *
 * Kept out of simple-pages.test.tsx (PRD D11): two pre-existing, unrelated
 * failures in that file (also reproduced on origin/main) would otherwise keep
 * this new case out of the CI subset.
 */
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSnapshot, FlywheelLastTick } from '@overdeck/contracts';
import { INITIAL_READ_MODEL_STATE } from '@overdeck/contracts';
import { DialogProvider } from '../DialogProvider';

// The narrative feed (stream/poll chain) opens a WS session asynchronously,
// unrelated to this test; mocked like in simple-pages.test.tsx.
vi.mock('./SimpleActivityFeed', () => ({
  SimpleActivityFeed: (props: { agent: { id: string } | null }) => (
    <div data-testid="simple-activity-feed" data-agent-id={props.agent?.id ?? ''} />
  ),
}));

// It reads the browser's tabs and has its own suite.
vi.mock('./SimpleBrowserTabs', () => ({ SimpleBrowserTabs: () => null }));

// PAN-8028: the words come from the project list and the conversations, whose reads are out of scope here.
vi.mock('../issue-times/useWordsOf', () => ({ useWordsOf: () => () => ({ text: 'Building', headline: 'An agent writes the code', sentence: 'Nothing needs you.' }) }));

// The page's question cards read the Needs-you list, whose feeds are out of scope here.
vi.mock('../../lib/selectors/needsYou', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/selectors/needsYou')>()),
  useNeedsYouItems: () => [],
}));

import { SimpleIssuePage } from './SimpleIssuePage';
import { useDashboardStore } from '../../lib/store';
import { useUiMode } from '../../lib/simple/uiMode';
import { FLYWHEEL_STATUS_QUERY_KEY } from '../../lib/flywheelApi';
import { flywheelStatus } from '../flywheel/__tests__/fixtures';
import type { Issue } from '../../types';

function makeIssue(overrides: Partial<Issue> = {}): Issue {
  return {
    id: 'PAN-1',
    identifier: 'PAN-1',
    title: 'Set up PostHog product analytics',
    status: 'In Progress',
    priority: 2,
    labels: [],
    url: 'https://github.com/eltmon/overdeck/issues/1',
    state: 'in_progress',
    ...overrides,
  } as Issue;
}

function makeAgent(overrides: Partial<AgentSnapshot> = {}): AgentSnapshot {
  return { id: 'agent-pan-1', issueId: 'PAN-1', status: 'running', role: 'work', ...overrides };
}

function renderIssuePage(status?: ReturnType<typeof flywheelStatus>) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  if (status) qc.setQueryData(FLYWHEEL_STATUS_QUERY_KEY, status);
  return render(
    <QueryClientProvider client={qc}>
      <DialogProvider>
        <SimpleIssuePage issueId="PAN-1" />
      </DialogProvider>
    </QueryClientProvider>,
  );
}

describe('SimpleIssuePage — Flywheel asks (PAN-5684)', () => {
  beforeEach(() => {
    useUiMode.setState({ mode: 'simple', simpleIssueId: 'PAN-1' });
    useDashboardStore.setState({
      ...INITIAL_READ_MODEL_STATE,
      issuesRaw: [makeIssue()],
      agentsById: { 'agent-pan-1': makeAgent() },
    } as never);
  });

  afterEach(() => {
    useDashboardStore.setState({ ...INITIAL_READ_MODEL_STATE } as never);
  });

  it('renders the issue-flywheel-asks section before the steps track when a tick names PAN-1', () => {
    const base = flywheelStatus();
    const lastTick: FlywheelLastTick = {
      ...base.lastTick!,
      needsYou: 'PAN-1 needs a scope decision',
      needsYouItems: [{ text: 'PAN-1 needs a scope decision' }],
    };
    renderIssuePage({ ...base, lastTick });

    const asks = screen.getByTestId('issue-flywheel-asks');
    const steps = screen.getByRole('list');
    expect(asks.compareDocumentPosition(steps) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('renders no issue-flywheel-asks section with no Flywheel tick', () => {
    renderIssuePage();
    expect(screen.queryByTestId('issue-flywheel-asks')).toBeNull();
  });
});
