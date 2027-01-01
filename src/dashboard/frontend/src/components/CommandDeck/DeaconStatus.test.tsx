import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';

import { DeaconStatus } from './DeaconStatus';

const STATUS = {
  isRunning: true, pid: 1, startedAt: null,
  deaconLite: { running: true, intervalMs: 60_000, lastRunAt: null, lastRunError: null },
};

function renderWith(status: Response) {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => (
    url.startsWith('/api/deacon/logs')
      ? Response.json({ logs: [{ timestamp: '2027-01-01T10:00:00Z', level: 'info', message: 'Patrol done' }] })
      : status
  )));
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <DeaconStatus />
    </QueryClientProvider>,
  );
}

afterEach(() => vi.unstubAllGlobals());

it('opens the tile and its logs with the keyboard (PAN-8431)', async () => {
  const user = userEvent.setup();
  renderWith(Response.json(STATUS));
  const tile = await screen.findByRole('button', { name: /Deacon/ });
  expect(tile).toHaveAttribute('aria-expanded', 'false');

  await user.tab();
  expect(tile).toHaveFocus();
  await user.keyboard('{Enter}');
  expect(tile).toHaveAttribute('aria-expanded', 'true');

  await user.tab();
  const logs = screen.getByRole('button', { name: 'Show logs' });
  expect(logs).toHaveFocus();
  await user.keyboard(' ');
  expect(logs).toHaveAttribute('aria-expanded', 'true');
  expect(await screen.findByText('Patrol done')).toBeInTheDocument();
  expect(logs).toHaveAccessibleName('Hide logs');
});

it('is no button while there is no status', async () => {
  renderWith(new Response(null, { status: 500 }));
  expect(await screen.findByText('unavailable')).toBeInTheDocument();
  expect(screen.queryByRole('button')).toBeNull();
});
