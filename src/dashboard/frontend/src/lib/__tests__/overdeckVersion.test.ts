import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { CHANGELOG_URL, bundleVersion, changelogUrl, useOverdeckVersion } from '../overdeckVersion';

function renderVersion(client: QueryClient) {
  return renderHook(() => useOverdeckVersion(), {
    wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children),
  });
}

describe('overdeckVersion (PAN-7787)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('links a release to its changelog entry, and a canary or no version to the top of the page', () => {
    expect(changelogUrl('0.102.0')).toBe(`${CHANGELOG_URL}#v0-102-0`);
    expect(changelogUrl('0.103.0-canary.4')).toBe(CHANGELOG_URL);
    expect(changelogUrl(null)).toBe(CHANGELOG_URL);
  });

  it('shows the bundle version until the first answer, without a request of its own', () => {
    vi.stubGlobal('__OVERDECK_FRONTEND_VERSION__', '0.101.0');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const { result } = renderVersion(new QueryClient());

    expect(result.current).toEqual({ version: '0.101.0', isDev: false, newerVersion: null });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("lends the query the poller's retry rule, which an invalidate then uses", () => {
    const client = new QueryClient();
    renderVersion(client);
    expect(client.getQueryCache().find({ queryKey: ['backend-health'] })?.options).toMatchObject({ retry: 1, retryDelay: 1000 });
  });

  it('has no version where neither the bundle nor the server says one', () => {
    expect(bundleVersion()).toBeNull();
    expect(renderVersion(new QueryClient()).result.current.version).toBeNull();
  });

  it('keeps the last answer of the server after a failed poll', async () => {
    vi.stubGlobal('__OVERDECK_FRONTEND_VERSION__', '0.101.0');
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(['backend-health'], { version: '0.102.0', isDev: true });
    const { result } = renderVersion(client);
    expect(result.current).toEqual({ version: '0.102.0', isDev: true, newerVersion: null });

    await client.prefetchQuery({ queryKey: ['backend-health'], queryFn: async () => { throw new Error('down'); }, staleTime: 0 });

    await waitFor(() => expect(client.getQueryState(['backend-health'])?.status).toBe('error'));
    expect(result.current).toEqual({ version: '0.102.0', isDev: true, newerVersion: null });
  });
});
