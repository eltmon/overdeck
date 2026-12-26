/** PAN-7198: the document viewer's read of an issue's plan. */
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useWorkspacePlanFileQuery } from '../queries';

function read(respond: () => Response) {
  const fetchPlan = vi.fn(async (_url: string) => respond());
  vi.stubGlobal('fetch', fetchPlan);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  return { client, fetchPlan, ...renderHook(() => useWorkspacePlanFileQuery('PAN-1'), { wrapper }) };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('useWorkspacePlanFileQuery', () => {
  it('reads the file and is refreshed by an invalidation of the workspace plan', async () => {
    const plan = { source: '{}', statuses: { a: 'completed' }, criticalPath: [] };
    const { result, client, fetchPlan } = read(() => Response.json(plan));
    await waitFor(() => expect(result.current.data).toEqual(plan));
    expect(fetchPlan).toHaveBeenCalledWith('/api/workspaces/PAN-1/plan?source=file');
    await client.invalidateQueries({ queryKey: ['workspace-plan', 'PAN-1'] });
    expect(fetchPlan).toHaveBeenCalledTimes(2);
  });

  it('answers null, not an error, for an issue without a plan', async () => {
    const { result } = read(() => Response.json({ error: 'No xBRIEF plan found' }, { status: 404 }));
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toBeNull();
  });

  it('reports any other failure', async () => {
    const { result } = read(() => Response.json({}, { status: 500 }));
    await waitFor(() => expect(result.current.isError).toBe(true));
  });
});
