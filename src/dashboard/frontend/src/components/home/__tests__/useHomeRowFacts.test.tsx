/** PAN-8034 — the agent and the cost of a row, and no request while the columns are off. */
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { AgentSnapshot } from '@overdeck/contracts';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useHomeColumns } from '../../../lib/homeColumns';
import { useHomeRowFacts } from '../useHomeRowFacts';

const AGENT = { id: 'agent-pan-1', role: 'work', runtime: 'claude-code', model: 'fable-5' } as AgentSnapshot;
const fetchMock = vi.fn(async () => Response.json({ issues: [{ issueId: 'PAN-1', totalCost: 12.5 }] }));

function facts() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  return renderHook(() => useHomeRowFacts(), { wrapper }).result;
}

describe('useHomeRowFacts', () => {
  beforeEach(() => {
    fetchMock.mockClear();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    useHomeColumns.setState({ shown: false });
    vi.unstubAllGlobals();
  });

  it('gives nothing and asks nothing while the columns are off', async () => {
    expect(facts().current).toBeUndefined();
    await new Promise((resolve) => { setTimeout(resolve, 0); });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('gives the agent and the whole cost of the issue, whatever the case of its id', async () => {
    useHomeColumns.setState({ shown: true });
    const result = facts();
    await waitFor(() => expect(result.current?.('PAN-1', AGENT)).toEqual({ agent: 'work · claude-code · fable-5', cost: '$12.50' }));
    expect(result.current?.('pan-1', AGENT).cost).toBe('$12.50');
  });

  it('says "—" for what is not known', async () => {
    useHomeColumns.setState({ shown: true });
    const result = facts();
    await waitFor(() => expect(result.current?.('PAN-1', undefined).cost).toBe('$12.50'));
    expect(result.current?.('PAN-2', undefined)).toEqual({ agent: '—', cost: '—' });
    expect(result.current?.(undefined, undefined)).toEqual({ agent: '—', cost: '—' });
  });
});
