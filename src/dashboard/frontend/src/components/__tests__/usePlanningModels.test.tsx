/** PAN-8267: the plan window knows what each harness may run, however long its model list is. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';

import { usePlanningModels } from '../usePlanningModels';

afterEach(() => { vi.unstubAllGlobals(); });

it('has a policy for each of 251 models', async () => {
  const ids = Array.from({ length: 251 }, (_, i) => `custom:acme/m${i}`);
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://localhost');
    if (url.pathname.endsWith('/available-models')) return Response.json({ custom: ids.map((id) => ({ id, name: id, costPer1MTokens: null })) });
    if (!url.pathname.endsWith('/harness-policy')) return Response.json({});
    const asked = url.searchParams.get('models')!.split(',');
    // As the server: too many ids give no decisions.
    if (asked.length > 250) return Response.json({ error: 'Invalid models parameter' }, { status: 400 });
    return Response.json({ decisions: Object.fromEntries(asked.map((id) => [id, { pi: { allowed: true } }])) });
  }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const { result } = renderHook(() => usePlanningModels(), { wrapper });
  await waitFor(() => expect(Object.keys(result.current.policy ?? {})).toHaveLength(251));
});

it('names the models of the xAI key apart from Grok Build (PAN-8570)', async () => {
  const row = (id: string, harness: string) => ({ id, name: id, costPer1MTokens: 4, harness });
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => (String(input).includes('/available-models')
    ? Response.json({ grok: [row('grok/grok-4.7', 'grok')], xai: [row('grok-4.7', 'pi')] })
    : Response.json({ decisions: {} }))));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const { result } = renderHook(() => usePlanningModels(), { wrapper });
  await waitFor(() => expect(result.current.groups.map((group) => group.label)).toEqual(['Grok Build', 'xAI API (Grok)']));
});
