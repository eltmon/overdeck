import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fleetUsageAnswer } from '../../__tests__/spendFixture';
import { MachinesSection } from '../MachinesSection';

// PAN-6056 WI-20: the Machines section, the former Costs page Machines tab.

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => (url === '/api/fleet/usage' ? Response.json(fleetUsageAnswer()) : Response.json({}))));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('MachinesSection', () => {
  it('renders the fleet usage table', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><MachinesSection /></QueryClientProvider>);
    expect(screen.getByText('Fleet usage from linked machines, duplicates removed')).toBeTruthy();
    expect(await screen.findByTestId('fleet-usage-row-laptop')).toBeTruthy();
  });
});
