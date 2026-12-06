import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const COST = {
  issueId: 'PAN-9', totalCost: 1.5, totalTokens: 1000, inputTokens: 800, outputTokens: 200, sessions: [],
  byModel: { 'claude-sonnet-4-6': { cost: 1.5, tokens: 1000 } }, byStage: { work: { cost: 1.5, tokens: 1000 } },
};

vi.mock('../../CommandDeck/ZoneCOverviewTabs/queries', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../CommandDeck/ZoneCOverviewTabs/queries')>()),
  useIssueCostsQuery: () => ({ data: COST, isLoading: false, isError: false }),
}));
vi.mock('../../../hooks/useCostStream', () => ({
  useIssueCostStream: () => ({ isLoading: false, issueCost: 0, issueEvents: [], error: null }),
}));

import { CostsTab } from '../../CommandDeck/ZoneCOverviewTabs/CostsTab';
import { CostBreakdownModal } from '../../CostBreakdownModal';
import { CostCard } from '../../Stage/cockpit/CostCard';
import { navigateToUsage } from '../navigateToUsage';
import { projectSpendUsageQuery } from '../OpenInUsageLink';

// PAN-6056 WI-24: existing cost surfaces link into the Usage page.

const ISSUE_QUERY = '?metric=cost&period=90d&breakdown=issue&focus=PAN-9';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

function wrap(node: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
}

describe('Usage deep links', () => {
  it('Project home "Spend this week" opens the project breakdown for 7 days', () => {
    navigateToUsage(projectSpendUsageQuery('PAN'));
    expect(`${window.location.pathname}${window.location.search}`).toBe('/usage?metric=cost&period=7d&breakdown=project&focus=PAN');
  });

  it('CostBreakdownModal opens the issue in Usage and closes', () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(COST)));
    const onClose = vi.fn();
    wrap(<CostBreakdownModal issueId="PAN-9" isOpen onClose={onClose} />);
    fireEvent.click(screen.getByTestId('open-in-usage'));
    expect(`${window.location.pathname}${window.location.search}`).toBe(`/usage${ISSUE_QUERY}`);
    expect(onClose).toHaveBeenCalled();
  });

  it('CostsTab and CostCard each link the issue into Usage', () => {
    wrap(<CostsTab issueId="PAN-9" />);
    fireEvent.click(screen.getByTestId('open-in-usage'));
    expect(window.location.search).toBe(ISSUE_QUERY);
    cleanup();
    window.history.replaceState(null, '', '/');

    wrap(<CostCard issueId="PAN-9" />);
    fireEvent.click(screen.getByTestId('open-in-usage'));
    expect(window.location.search).toBe(ISSUE_QUERY);
  });
});
