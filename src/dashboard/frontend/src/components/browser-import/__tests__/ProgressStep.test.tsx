import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BrowserCookieImportCheck, BrowserCookieImportRunStatus } from '@overdeck/contracts';
import { COOKIE_IMPORT_POLL_MS } from '../../../lib/cookieImportApi';
import { ProgressStep } from '../ProgressStep';

vi.mock('../../../lib/wsTransport', () => ({
  ensureDashboardSession: vi.fn().mockResolvedValue(undefined),
  dashboardMutationJsonHeaders: vi.fn().mockResolvedValue({ 'Content-Type': 'application/json' }),
}));

// PAN-6045 §5.14 / approved state import.progress.

const check: BrowserCookieImportCheck = {
  checkId: 'c-1', sourceLabel: 'Chrome · Default', sourceName: 'Chrome', total: 1204, importable: 1204, skippedGoogle: 0, skippedInvalid: 0, domains: [], moreDomains: 0,
};
const status = (state: BrowserCookieImportRunStatus['state'], written: number): BrowserCookieImportRunStatus => ({
  checkId: 'c-1', state, total: 1204, written, currentDomain: state === 'running' ? 'github.com' : null, result: null, failure: null,
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('ProgressStep', () => {
  it('shows the progress with Cancel disabled and stops polling once the import is done', async () => {
    vi.useFakeTimers();
    const answers = [status('running', 600), status('done', 1204)];
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(answers.shift() ?? status('done', 1204)), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const onStatus = vi.fn();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <ProgressStep check={check} status={status('running', 0)} onStatus={onStatus} onCancel={vi.fn()} />
      </QueryClientProvider>,
    );
    expect(screen.getByText('Importing 1,204 cookies…')).toBeInTheDocument();
    const cancel = screen.getByRole('button', { name: 'Cancel' });
    expect(cancel).toBeDisabled();
    expect(cancel).toHaveAttribute('title', 'Available when the import finishes');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(COOKIE_IMPORT_POLL_MS);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(COOKIE_IMPORT_POLL_MS);
    });
    expect(onStatus).toHaveBeenLastCalledWith(expect.objectContaining({ state: 'done' }));
    const calls = fetchMock.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(COOKIE_IMPORT_POLL_MS * 4);
    });
    expect(fetchMock.mock.calls.length).toBe(calls);
  });
});
