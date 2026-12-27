import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { CostBreakdownModal } from '../CostBreakdownModal';

// PAN-7459: advisor calls and the low-estimate sentence in the issue cost dialog.

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function show(over: Record<string, unknown> = {}) {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    issueId: 'PAN-1', totalCost: 2.81, inputTokens: 10, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 40,
    lastUpdated: '2026-12-26T10:00:00.000Z', models: {}, unknownCacheWrite: 0,
    stages: { implementation: { cost: 1.38, calls: 7, tokens: 1_000 }, advisor: { cost: 1.43, calls: 1, tokens: 154_418 } },
    ...over,
  })));
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <CostBreakdownModal issueId="PAN-1" isOpen onClose={vi.fn()} />
    </QueryClientProvider>,
  );
}

describe('CostBreakdownModal', () => {
  it('shows advisor calls as a stage with its own calls, tokens and cost', async () => {
    show();
    const row = (await screen.findByText('Advisor')).parentElement!;
    expect(row.textContent).toContain('154K tokens');
    expect(row.textContent).toContain('1 calls');
    expect(row.textContent).toContain('1.43');
    expect(screen.queryByText('Other')).toBeNull();
    expect(screen.queryByText(/At least this much/)).toBeNull();
  });

  it('says that the cost is a lower bound while cache writes have no recorded duration', async () => {
    show({ unknownCacheWrite: 12_300 });
    expect(await screen.findByText('At least this much: 12.3K cache-write tokens have no recorded duration, so they count at the lower 5-minute price.')).toBeTruthy();
  });
});
