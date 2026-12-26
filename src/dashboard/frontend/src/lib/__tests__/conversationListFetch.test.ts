/** PAN-7177: the page keeps the list it holds and asks only for what changed. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const HEADER = 'x-overdeck-list-mark';
const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>();
const asked = () => fetchMock.mock.calls.map(([, init]) => new Headers(init?.headers).get(HEADER));
const answer = (body: unknown, mark?: string) => fetchMock.mockResolvedValueOnce(Response.json(body, mark ? { headers: { [HEADER]: mark } } : undefined));
const conv = (name: string, title = name) => ({ name, title });

let fetchConversations: typeof import('../conversationListFetch').fetchConversations;
beforeEach(async () => {
  vi.resetModules();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  ({ fetchConversations } = await import('../conversationListFetch'));
});
afterEach(() => { vi.unstubAllGlobals(); });

it('joins the changed rows to the list it holds, and keeps the others as they are', async () => {
  answer([conv('a'), conv('b')], 'r-1');
  const first = await fetchConversations();
  answer({ changed: [conv('b', 'renamed')] }, 'r-2');
  const second = await fetchConversations();
  expect(second).toEqual([conv('a'), conv('b', 'renamed')]);
  expect(second[0]).toBe(first[0]);
  answer({ changed: [conv('c')], order: ['c', 'b'] }, 'r-3');
  expect(await fetchConversations()).toEqual([conv('c'), conv('b', 'renamed')]);
  expect(asked()).toEqual(['new', 'r-1', 'r-2']);
});

it('takes the whole list from a server that was restarted', async () => {
  answer([conv('a'), conv('b')], 'r-1');
  await fetchConversations();
  answer([conv('b'), conv('c')], 's-1');
  expect(await fetchConversations()).toEqual([conv('b'), conv('c')]);
  answer({ changed: [] }, 's-1');
  expect(await fetchConversations()).toEqual([conv('b'), conv('c')]);
  expect(asked()).toEqual(['new', 'r-1', 's-1']);
});

it('takes the whole list each time from an older server', async () => {
  answer([conv('a')]);
  answer([conv('b')]);
  expect([await fetchConversations(), await fetchConversations()]).toEqual([[conv('a')], [conv('b')]]);
  expect(asked()).toEqual(['new', 'new']);
});

it('asks for the whole list when a named row is missing', async () => {
  answer([conv('a')], 'r-1');
  await fetchConversations();
  answer({ changed: [], order: ['a', 'lost'] }, 'r-2');
  answer([conv('a'), conv('lost')], 'r-2');
  expect(await fetchConversations()).toEqual([conv('a'), conv('lost')]);
  expect(asked()).toEqual(['new', 'r-1', 'new']);
});

it('keeps the list it holds when a read fails', async () => {
  answer([conv('a')], 'r-1');
  await fetchConversations();
  fetchMock.mockResolvedValueOnce(new Response('{}', { status: 500 }));
  await expect(fetchConversations()).rejects.toThrow('Failed to fetch conversations');
  answer({ changed: [] }, 'r-1');
  expect(await fetchConversations()).toEqual([conv('a')]);
});
