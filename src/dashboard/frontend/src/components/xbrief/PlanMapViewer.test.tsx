import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PlanMapViewer } from './PlanMapViewer';

const plan = {
  xBRIEFInfo: { version: '0.8', created: '2026-12-24T00:00:00Z' },
  plan: { id: 'pan-1', title: 'A plan', status: 'running', items: [{ id: 'one', title: 'First item', status: 'pending' }], edges: [] },
};

function show(answer: () => Response) {
  vi.stubGlobal('fetch', vi.fn(async () => answer()));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><PlanMapViewer issueId="PAN-1" /></QueryClientProvider>);
  return client;
}

describe('PlanMapViewer', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('says there is no plan, and leaves null for the other readers of the plan (PAN-7243)', async () => {
    const client = show(() => Response.json({ error: 'No plan' }, { status: 404 }));
    expect(await screen.findByText('No plan to map yet.')).toBeInTheDocument();
    expect(client.getQueryData(['plan', 'PAN-1'])).toBeNull();
  });

  it('draws the items of a plan', async () => {
    show(() => Response.json(plan));
    expect(await screen.findByText('First item')).toBeInTheDocument();
  });
});
