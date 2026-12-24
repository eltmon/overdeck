/**
 * PAN-5684 — Simple Home renders a Flywheel needs-you item as the generic
 * item card and opens it through item.open(), never openSimpleIssue.
 *
 * Kept out of simple-pages.test.tsx (PRD D11): two pre-existing, unrelated
 * failures in that file (also reproduced on origin/main) would otherwise keep
 * this new case out of the CI subset.
 */
import { fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { INITIAL_READ_MODEL_STATE } from '@overdeck/contracts';
import { DialogProvider } from '../DialogProvider';

let needsYouItemsOverride: import('../../lib/selectors/needsYou').NeedsYouItem[] | null = null;
vi.mock('../../lib/selectors/needsYou', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/selectors/needsYou')>();
  return {
    ...actual,
    useNeedsYouItems: (opts?: { projectKey?: string }) => {
      const real = actual.useNeedsYouItems(opts);
      return needsYouItemsOverride ?? real;
    },
  };
});

vi.mock('./SimpleActivityFeed', () => ({
  SimpleActivityFeed: () => <div data-testid="simple-activity-feed" />,
}));
// Avoids ModelPicker's async model-catalog fetch (unrelated to this test) racing teardown.
vi.mock('../home/HomeComposer', () => ({ HomeComposer: () => null }));
vi.mock('../home/GetSetUpCard', () => ({
  GetSetUpCard: () => null,
  useGetSetUpReport: () => ({ report: undefined, valid: false, requiredFailing: false, dockerMissing: false, recheck: async () => {}, isRefreshing: false }),
}));

import { SimpleHomePage } from './SimpleHomePage';
import { useDashboardStore } from '../../lib/store';
import { useUiMode } from '../../lib/simple/uiMode';
import type { NeedsYouItem } from '../../lib/selectors/needsYou';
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

function renderWithProviders(ui: React.ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <DialogProvider>{ui}</DialogProvider>
    </QueryClientProvider>,
  );
}

describe('SimpleHomePage — Flywheel needs-you item (PAN-5684)', () => {
  beforeEach(() => {
    useUiMode.setState({ mode: 'simple', simpleIssueId: null });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/settings/available-models') return Response.json({});
      if (url === '/api/settings/openrouter/models') return Response.json({ models: [], favorites: [] });
      if (url === '/api/settings') return Response.json({ models: {} });
      if (url.includes('/api/settings/harness-policy')) return Response.json({ decisions: {} });
      if (url === '/api/issues/resource-allocated?scan=1&kept=1') return Response.json([]);
      if (url === '/api/registered-projects') return Response.json([{ key: 'overdeck', name: 'overdeck', path: '/tmp' }]);
      if (url === '/api/prerequisites') return Response.json({ platform: 'linux', allRequiredFound: true, checks: [] });
      if (url === '/api/conversations/pending-input') return Response.json([]);
      if (url === '/api/conversations') return Response.json([]);
      return Response.json({});
    }));
    useDashboardStore.setState({
      ...INITIAL_READ_MODEL_STATE,
      issuesRaw: [makeIssue()],
      agentsById: {},
      derivedIssueStateByIssueId: { 'PAN-1': { issueId: 'PAN-1', state: 'working', attention: 'needs-you' } },
      backendPanesById: {},
    } as never);
  });

  afterEach(() => {
    needsYouItemsOverride = null;
    vi.unstubAllGlobals();
  });

  it("renders a Flywheel item as a generic card, and Open calls the item's open() (not openSimpleIssue)", () => {
    const openMock = vi.fn();
    needsYouItemsOverride = [
      { key: 'flywheel:decide-x', kind: 'flywheel', title: 'PAN-1', ask: 'decide X', open: openMock, issueId: 'PAN-1', target: 'https://example.com/x' },
    ] satisfies NeedsYouItem[];

    renderWithProviders(<SimpleHomePage />);

    const [card] = screen.getAllByTestId('simple-needs-you-card');
    expect(within(card!).getByText('decide X')).toBeInTheDocument();
    fireEvent.click(within(card!).getByRole('button', { name: 'Open' }));
    expect(openMock).toHaveBeenCalledTimes(1);
  });
});
