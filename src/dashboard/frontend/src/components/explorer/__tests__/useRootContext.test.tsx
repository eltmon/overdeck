/** PAN-8030: every reader of the shared list of folders leaves a failed read as an error, never as "no folders". */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { useRootContext } from '../rootForConversation';

afterEach(() => vi.unstubAllGlobals());

it('keeps a failed read of the workspace list an error in the shared query', async () => {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => String(input).includes('/api/workspace-registry')
    ? new Response('{}', { status: 500 })
    : Response.json([])));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const { result, unmount } = renderHook(() => useRootContext(), { wrapper });
  await waitFor(() => expect(client.getQueryState(['workspace-registry'])?.status).toBe('error'));
  expect(client.getQueryData(['workspace-registry'])).toBeUndefined();
  expect(result.current.workspaces).toEqual([]);
  unmount();
  client.clear();
});
