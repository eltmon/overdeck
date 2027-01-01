import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import type { StartAccount } from '@overdeck/contracts';
import { applyDefaultConversationModel, getDefaultConversationModel } from '../../chat/defaultConversationModel';
import type { GetSetUpReport } from '../setUpReport';
import { useOnlyAccountAsDefault } from '../useOnlyAccountAsDefault';

vi.mock('../../../lib/wsTransport', () => ({ dashboardMutationJsonHeaders: async () => ({}) }));
afterEach(() => { vi.unstubAllGlobals(); applyDefaultConversationModel(''); });

const report = (becomesDefault?: StartAccount) => ({
  platform: 'win32', allRequiredFound: true, checks: [],
  startAccount: { account: 'chatgpt', signedIn: true, asks: false, offered: [], ...(becomesDefault ? { becomesDefault } : {}) },
}) as GetSetUpReport;

function run(first: GetSetUpReport | undefined, answer: () => Response) {
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => answer());
  vi.stubGlobal('fetch', fetchMock);
  const client = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const hook = renderHook(({ value }) => useOnlyAccountAsDefault(value), { wrapper, initialProps: { value: first } });
  return { fetchMock, show: (value: GetSetUpReport) => hook.rerender({ value }) };
}

it('chooses the account once, and the message box gets its model', async () => {
  const { fetchMock, show } = run(undefined, () => Response.json({ model: 'gpt-6-luna', waiting: null }));
  show(report());
  expect(fetchMock).not.toHaveBeenCalled();
  show(report('chatgpt'));
  await waitFor(() => expect(getDefaultConversationModel()).toBe('gpt-6-luna'));
  show(report('chatgpt'));
  expect(fetchMock.mock.calls.map(([url, init]) => [url, init?.body])).toEqual([['/api/start-account', '{"account":"chatgpt","automatic":true}']]);
});

it('keeps a default model that somebody saved meanwhile, and reads the report again', async () => {
  const invalidate = vi.spyOn(QueryClient.prototype, 'invalidateQueries');
  run(report('chatgpt'), () => Response.json({ code: 'default-set' }, { status: 409 }));
  await waitFor(() => expect(invalidate.mock.calls).toEqual([[{ queryKey: ['prerequisites'] }]]));
  expect(getDefaultConversationModel()).not.toBe('gpt-6-luna');
  invalidate.mockRestore();
});

it('does not try again and again when the server cannot store it', async () => {
  const { fetchMock, show } = run(report('chatgpt'), () => new Response('{}', { status: 500 }));
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  show(report('chatgpt'));
  await new Promise((resolve) => { setTimeout(resolve, 20); });
  expect(fetchMock).toHaveBeenCalledTimes(1);
});
