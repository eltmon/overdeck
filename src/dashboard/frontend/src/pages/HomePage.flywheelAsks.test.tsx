/**
 * PAN-5684 — Home renders a Flywheel needs-you item as the generic
 * item card, whose title opens it through item.open().
 */
import { fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { INITIAL_READ_MODEL_STATE } from '@overdeck/contracts';
import { DialogProvider } from '../components/DialogProvider';

let needsYouItemsOverride: import('../lib/selectors/needsYou').NeedsYouItem[] | null = null;
vi.mock('../lib/selectors/needsYou', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/selectors/needsYou')>();
  return {
    ...actual,
    useNeedsYouItems: (opts?: { projectKey?: string }) => {
      const real = actual.useNeedsYouItems(opts);
      return needsYouItemsOverride ?? real;
    },
  };
});

// Avoids ModelPicker's async model-catalog fetch (unrelated to this test) racing teardown.
vi.mock('../components/home/HomeComposer', () => ({ HomeComposer: () => null }));
vi.mock('../components/home/GetSetUpCard', () => ({
  GetSetUpCard: () => null,
  useGetSetUpReport: () => ({ report: undefined, valid: false, requiredFailing: false, dockerMissing: false, recheck: async () => {}, isRefreshing: false }),
}));

import { HomePage } from './HomePage';
import { useDashboardStore } from '../lib/store';
import type { NeedsYouItem } from '../lib/selectors/needsYou';
import type { Issue } from '../types';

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

describe('HomePage — Flywheel needs-you item (PAN-5684)', () => {
  beforeEach(() => {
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

  it("renders a Flywheel item as a generic card, and its title calls the item's open()", () => {
    const openMock = vi.fn();
    needsYouItemsOverride = [
      { key: 'flywheel:decide-x', kind: 'flywheel', title: 'PAN-1', ask: 'decide X', open: openMock, issueId: 'PAN-1', target: 'https://example.com/x' },
    ] satisfies NeedsYouItem[];

    renderWithProviders(<HomePage />);

    const [card] = screen.getAllByTestId('home-needs-you-row');
    expect(within(card!).getByText('decide X')).toBeInTheDocument();
    fireEvent.click(within(card!).getByRole('button', { name: 'PAN-1' }));
    expect(openMock).toHaveBeenCalledTimes(1);
  });
});
