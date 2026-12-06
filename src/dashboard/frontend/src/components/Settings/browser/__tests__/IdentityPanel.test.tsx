import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IdentityPanel } from '../IdentityPanel';

vi.mock('../../../../lib/wsTransport', () => ({
  ensureDashboardSession: vi.fn().mockResolvedValue(undefined),
  dashboardMutationJsonHeaders: vi.fn().mockResolvedValue({ 'Content-Type': 'application/json' }),
}));

// PAN-6044 WI-19: Settings → Browser → Browser identity (§5.15).

afterEach(() => {
  vi.restoreAllMocks();
});

describe('IdentityPanel (PAN-6044)', () => {
  it('shows the mode and writes Chrome-compatible', async () => {
    const writes: unknown[] = [];
    global.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'PUT') writes.push(JSON.parse(init.body as string));
      return new Response(JSON.stringify({ defaultProfileId: 'default', scope: 'shared', identity: 'standard' }), { status: 200 });
    }) as unknown as typeof fetch;
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <IdentityPanel />
      </QueryClientProvider>,
    );
    expect(screen.getByText('Takes effect for new tabs.')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Standard' })).toHaveAttribute('aria-checked', 'true'));
    fireEvent.click(screen.getByRole('radio', { name: 'Chrome-compatible' }));
    await waitFor(() => expect(writes).toEqual([{ identity: 'chrome' }]));
  });
});
