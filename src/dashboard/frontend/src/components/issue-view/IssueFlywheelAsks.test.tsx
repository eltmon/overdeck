/**
 * PAN-5684 — IssueFlywheelAsks reads the ['flywheel', 'status'] cache
 * cache-only (NFR-1): it never fetches on its own, so every test seeds the
 * query cache directly and installs stubFetch to prove no request escapes.
 */
import { render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import type { FlywheelLastTick } from '@overdeck/contracts';
import { FLYWHEEL_STATUS_QUERY_KEY } from '../../lib/flywheelApi';
import { flywheelStatus, stubFetch } from '../flywheel/__tests__/fixtures';
import { IssueFlywheelAsks } from './IssueFlywheelAsks';

function renderWithCache(status: ReturnType<typeof flywheelStatus>, dataUpdatedAt?: number) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(FLYWHEEL_STATUS_QUERY_KEY, status, dataUpdatedAt !== undefined ? { updatedAt: dataUpdatedAt } : undefined);
  return render(
    <QueryClientProvider client={client}>
      <IssueFlywheelAsks issueId="MIN-1157" className="mt-4" />
    </QueryClientProvider>,
  );
}

describe('IssueFlywheelAsks (PAN-5684)', () => {
  it('renders both MIN-1157 rows with no raw target in their text', () => {
    const fetchMock = stubFetch(() => undefined);
    const base = flywheelStatus();
    const lastTick: FlywheelLastTick = {
      ...base.lastTick!,
      needsYou: 'MIN-1157 decide A <https://linear.app/x/issue/MIN-1157>; MIN-1157 decide B',
      needsYouItems: [
        { text: 'MIN-1157 decide A <https://linear.app/x/issue/MIN-1157>' },
        { text: 'MIN-1157 decide B' },
      ],
    };
    renderWithCache({ ...base, lastTick });

    const asks = screen.getAllByTestId('issue-flywheel-ask');
    expect(asks).toHaveLength(2);
    expect(asks[0]!.textContent).toContain('decide A');
    expect(asks[0]!.textContent).not.toContain('<https');
    expect(asks[1]!.textContent).toContain('decide B');
    expect(asks[1]!.textContent).not.toContain('<https');
    expect(fetchMock.mock.calls.some(([url]) => String(url) === '/api/flywheel/status')).toBe(false);
  });

  it("renders the first row's link with the target host label and opens in a new tab", () => {
    stubFetch(() => undefined);
    const base = flywheelStatus();
    const lastTick: FlywheelLastTick = {
      ...base.lastTick!,
      needsYou: 'MIN-1157 decide A <https://linear.app/x/issue/MIN-1157>; MIN-1157 decide B',
      needsYouItems: [
        { text: 'MIN-1157 decide A <https://linear.app/x/issue/MIN-1157>' },
        { text: 'MIN-1157 decide B' },
      ],
    };
    renderWithCache({ ...base, lastTick });

    const [first] = screen.getAllByTestId('issue-flywheel-ask');
    const link = within(first!).getByTestId('issue-flywheel-ask-link');
    expect(link).toHaveAttribute('href', 'https://linear.app/x/issue/MIN-1157');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveTextContent('Open linear.app');
  });

  it('renders nothing for an issue not named, and a multi-issue row renders on both named issues', () => {
    stubFetch(() => undefined);
    const base = flywheelStatus();
    const lastTick: FlywheelLastTick = {
      ...base.lastTick!,
      needsYou: 'Merge PAN-1 after PAN-2',
      needsYouItems: [{ text: 'Merge PAN-1 after PAN-2' }],
    };
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(FLYWHEEL_STATUS_QUERY_KEY, { ...base, lastTick });

    const { rerender } = render(
      <QueryClientProvider client={client}>
        <IssueFlywheelAsks issueId="PAN-9" className="mt-4" />
      </QueryClientProvider>,
    );
    expect(screen.queryByTestId('issue-flywheel-asks')).toBeNull();

    rerender(
      <QueryClientProvider client={client}>
        <IssueFlywheelAsks issueId="PAN-1" className="mt-4" />
      </QueryClientProvider>,
    );
    expect(screen.getAllByTestId('issue-flywheel-ask')).toHaveLength(1);

    rerender(
      <QueryClientProvider client={client}>
        <IssueFlywheelAsks issueId="PAN-2" className="mt-4" />
      </QueryClientProvider>,
    );
    expect(screen.getAllByTestId('issue-flywheel-ask')).toHaveLength(1);
  });

  it('falls back to the previous run when lastTick is null (PAN-5666)', () => {
    stubFetch(() => undefined);
    const base = flywheelStatus();
    const previousTick: FlywheelLastTick = {
      ...base.lastTick!,
      needsYou: 'MIN-1157 decide A <https://linear.app/x/issue/MIN-1157>; MIN-1157 decide B',
      needsYouItems: [
        { text: 'MIN-1157 decide A <https://linear.app/x/issue/MIN-1157>' },
        { text: 'MIN-1157 decide B' },
      ],
    };
    renderWithCache({
      ...base,
      lastTick: null,
      previousRun: { conversation: { name: 'conv-flywheel~ab12cd34', id: 7, createdAt: '2026-09-23T07:00:00.000Z', endedAt: '2026-09-23T09:00:00.000Z' }, lastTick: previousTick, stoppedCleanly: true },
    });

    expect(screen.getAllByTestId('issue-flywheel-ask')).toHaveLength(2);
  });

  it("renders 'Open link' for a target that does not parse, and never fetches even with a stale cache entry", () => {
    const fetchMock = stubFetch(() => undefined);
    const base = flywheelStatus();
    const lastTick: FlywheelLastTick = {
      ...base.lastTick!,
      needsYou: 'MIN-1157 decide A <https://%>',
      needsYouItems: [{ text: 'MIN-1157 decide A <https://%>' }],
    };
    renderWithCache({ ...base, lastTick }, Date.now() - 31_000);

    const [ask] = screen.getAllByTestId('issue-flywheel-ask');
    const link = within(ask!).getByTestId('issue-flywheel-ask-link');
    expect(link).toHaveTextContent('Open link');
    expect(fetchMock.mock.calls.some(([url]) => String(url) === '/api/flywheel/status')).toBe(false);
  });
});
