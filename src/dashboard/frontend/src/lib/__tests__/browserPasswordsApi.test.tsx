import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../wsTransport', () => ({
  ensureDashboardSession: vi.fn(async () => undefined),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'csrf-test' })),
}));

import {
  BrowserPasswordsRouteError,
  browserPasswordEntriesKey,
  useAddPassword,
  useBrowserPasswordEntries,
  useBrowserPasswordsStatus,
  useDeleteAllPasswords,
  useDeletePassword,
  useEditPassword,
  useImportBrowserPasswords,
  useImportCsvPasswords,
  usePasswordImportSources,
  useReauthBrowserPasswords,
  useRemoveNeverOrigin,
  useRevealPassword,
} from '../browserPasswordsApi';

// PAN-6046 (PRD WI-18): each hook calls its documented route; fetch is stubbed.

let calls: Array<{ url: string; method: string; body: unknown }>;
let reply: (url: string, method: string) => { status: number; body?: unknown };
let queryClient: QueryClient;

beforeEach(() => {
  calls = [];
  reply = () => ({ status: 200, body: {} });
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET';
      calls.push({ url, method, body: init.body ? JSON.parse(String(init.body)) : null });
      const answer = reply(url, method);
      return answer.status === 204 ? new Response(null, { status: 204 }) : new Response(JSON.stringify(answer.body ?? {}), { status: answer.status });
    }),
  );
});

afterEach(() => vi.unstubAllGlobals());

const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;

describe('browserPasswordsApi', () => {
  it('reads the status, entries and import sources', async () => {
    renderHook(() => useBrowserPasswordsStatus(), { wrapper });
    renderHook(() => useBrowserPasswordEntries('default'), { wrapper });
    renderHook(() => usePasswordImportSources(), { wrapper });
    await waitFor(() => expect(calls).toHaveLength(3));
    expect(calls.map((call) => `${call.method} ${call.url}`).sort()).toEqual([
      'GET /api/browser/passwords/default/entries',
      'GET /api/browser/passwords/import/sources',
      'GET /api/browser/passwords/status',
    ]);
  });

  it('sends each mutation to its documented method and path', async () => {
    const hooks = renderHook(
      () => ({
        add: useAddPassword('default'),
        edit: useEditPassword('default'),
        remove: useDeletePassword('default'),
        removeAll: useDeleteAllPasswords('default'),
        never: useRemoveNeverOrigin('default'),
        reauth: useReauthBrowserPasswords(),
        reveal: useRevealPassword('default'),
        importBrowser: useImportBrowserPasswords('default'),
        importCsv: useImportCsvPasswords('default'),
      }),
      { wrapper },
    );
    const h = () => hooks.result.current;
    await act(async () => {
      await h().add.mutateAsync({ site: 'a.test', username: 'u', password: 'p', note: '' });
      await h().edit.mutateAsync({ entryId: 'e1', edit: { username: 'v' } });
      await h().remove.mutateAsync('e1');
      await h().removeAll.mutateAsync();
      await h().never.mutateAsync('https://a.test');
      await h().reauth.mutateAsync({ password: 'x', purpose: 'fill', tabId: 't1' });
      await h().reveal.mutateAsync('e1');
      await h().importBrowser.mutateAsync({ sourceId: 'chrome', profileDirectory: 'Default' });
      await h().importCsv.mutateAsync({ fileName: 'a.csv', text: 'url' });
    });
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      'POST /api/browser/passwords/default/entries',
      'PUT /api/browser/passwords/default/entries/e1',
      'DELETE /api/browser/passwords/default/entries/e1',
      'DELETE /api/browser/passwords/default/entries',
      'DELETE /api/browser/passwords/default/never?origin=https%3A%2F%2Fa.test',
      'POST /api/browser/passwords/reauth',
      'POST /api/browser/passwords/default/entries/e1/reveal',
      'POST /api/browser/passwords/default/import/browser',
      'POST /api/browser/passwords/default/import/csv',
    ]);
    expect(calls[1]?.body).toEqual({ username: 'v' });
    expect(calls[5]?.body).toEqual({ password: 'x', purpose: 'fill', tabId: 't1' });
  });

  it('turns a refusal into an error with the route code and extra fields', async () => {
    reply = () => ({ status: 403, body: { error: 'reauth_required', message: 'Enter your system password.', method: 'system-password' } });
    const { result } = renderHook(() => useRevealPassword('default'), { wrapper });
    let caught: unknown;
    await act(async () => {
      caught = await result.current.mutateAsync('e1').catch((error: unknown) => error);
    });
    expect(caught).toBeInstanceOf(BrowserPasswordsRouteError);
    expect(caught).toMatchObject({ status: 403, code: 'reauth_required', message: 'Enter your system password.', extra: { method: 'system-password' } });
  });

  it('invalidates the profile entries after a successful add', async () => {
    queryClient.setQueryData(browserPasswordEntriesKey('default'), { entries: [], neverOrigins: [] });
    const { result } = renderHook(() => useAddPassword('default'), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ site: 'a.test', username: 'u', password: 'p', note: '' });
    });
    expect(queryClient.getQueryState(browserPasswordEntriesKey('default'))?.isInvalidated).toBe(true);
  });
});
