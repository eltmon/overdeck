import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConversationOutline, OutlineRow } from '@overdeck/contracts';
import type { ChatMessage } from '../../chat-types';
import { useConversationOutline } from '../useConversationOutline';

const at = (i: number) => new Date(Date.UTC(2026, 11, 24) + i * 1000).toISOString();
const message = (i: number): ChatMessage => ({ id: `m${i}`, role: 'user', text: `${i}`, createdAt: at(i), sequence: i });
const range = (from: number, to: number) => Array.from({ length: to - from }, (_, k) => message(from + k));
const row = (i: number): OutlineRow => ({ position: i, messageId: `m${i}`, at: at(i), kind: 'typed', preview: `${i}` });

/** A server whose transcript has a message at each position below `size`, indexed `step` rows at a time. */
function stubServer(server: { size: number; step?: number; transcript?: string }) {
  const fetchMock = vi.fn(async (input: string) => {
    const after = Number(new URL(input, 'http://localhost').searchParams.get('after') ?? -1);
    const end = Math.min(server.size, after + 1 + (server.step ?? Infinity));
    const answer: ConversationOutline = {
      supported: true, transcript: server.transcript ?? '1:2', complete: end === server.size,
      rows: range(after + 1, end).map((_, k) => row(after + 1 + k)),
    };
    return Response.json(answer);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function setup(initial: Partial<Parameters<typeof useConversationOutline>[0]>) {
  const client = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const base = { name: 'conv-a', agentId: undefined, transcript: '1:2', messages: range(90, 100), hasOlder: true, enabled: true };
  const hook = renderHook((props: typeof initial) => useConversationOutline({ ...base, ...props }), { initialProps: initial, wrapper });
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
  return { hook, settle };
}

const urls = (fetchMock: ReturnType<typeof stubServer>) => fetchMock.mock.calls.map(([url]) => String(url));

afterEach(() => { vi.unstubAllGlobals(); });

describe('useConversationOutline', () => {
  it('asks once for an open conversation and 100 new messages', async () => {
    const fetchMock = stubServer({ size: 100 });
    const { hook, settle } = setup({});
    await waitFor(() => expect(hook.result.current.complete).toBe(true));
    expect(hook.result.current.rows).toHaveLength(100);
    for (let i = 101; i <= 200; i++) hook.rerender({ messages: range(90, i) });
    await settle();
    expect(urls(fetchMock)).toEqual(['/api/conversations/conv-a/outline']);
  });

  it('asks again with the last position until the outline is complete', async () => {
    const fetchMock = stubServer({ size: 100, step: 40 });
    const { hook } = setup({});
    await waitFor(() => expect(hook.result.current.complete).toBe(true));
    expect(hook.result.current.rows.map((r) => r.position)).toEqual(range(0, 100).map((m) => m.sequence));
    expect(urls(fetchMock).map((url) => url.split('?')[1])).toEqual([undefined, 'after=39', 'after=79']);
  });

  it('asks once more after a gap, and keeps the rows it had', async () => {
    const server = { size: 100 };
    const fetchMock = stubServer(server);
    const { hook, settle } = setup({});
    await waitFor(() => expect(hook.result.current.complete).toBe(true));
    server.size = 500;
    hook.rerender({ messages: range(450, 500) });
    await waitFor(() => expect(hook.result.current.rows).toHaveLength(500));
    hook.rerender({ messages: range(450, 501) });
    await settle();
    expect(urls(fetchMock).map((url) => url.split('?')[1])).toEqual([undefined, 'after=99']);
  });

  it('sees no gap when the loaded rows start after the last message of the outline', async () => {
    // The newest 10 rows are answers of a long turn: the outline has no message among them.
    const fetchMock = stubServer({ size: 50 });
    const { hook, settle } = setup({});
    await waitFor(() => expect(hook.result.current.complete).toBe(true));
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('reads another transcript from its start', async () => {
    const server = { size: 100, transcript: '1:2' };
    const fetchMock = stubServer(server);
    const { hook } = setup({});
    await waitFor(() => expect(hook.result.current.complete).toBe(true));
    Object.assign(server, { size: 3, transcript: '1:9' });
    hook.rerender({ transcript: '1:9', messages: range(0, 3) });
    await waitFor(() => expect(hook.result.current.rows).toHaveLength(3));
    expect(urls(fetchMock)).toEqual(Array(2).fill('/api/conversations/conv-a/outline'));
  });

  it('starts again when the file is replaced between two steps', async () => {
    const server = { size: 100, step: 60, transcript: '1:2' };
    const fetchMock = stubServer(server);
    fetchMock.mockImplementationOnce(async () => {
      Object.assign(server, { size: 5, transcript: '1:9' });
      return Response.json({ supported: true, transcript: '1:2', complete: false, rows: range(0, 60).map((_, i) => row(i)) });
    });
    const { hook } = setup({});
    await waitFor(() => expect(hook.result.current.complete).toBe(true));
    expect(hook.result.current.rows.map((r) => r.position)).toEqual([0, 1, 2, 3, 4]);
  });

  it('drops all rows of a transcript that was rewritten in the same file', async () => {
    const server = { size: 100, transcript: '1:2:a' };
    const fetchMock = stubServer(server);
    const { hook, settle } = setup({});
    await waitFor(() => expect(hook.result.current.complete).toBe(true));
    // A rewind cuts the file to 95 messages. The loaded rows are replaced, and the file has the same id for them.
    Object.assign(server, { size: 95, transcript: '1:2:b' });
    hook.rerender({ messages: range(90, 95) });
    await waitFor(() => expect(hook.result.current.rows).toHaveLength(95));
    await settle();
    expect(urls(fetchMock).map((url) => url.split('?')[1])).toEqual([undefined, 'after=99', undefined]);
  });

  it('asks only once about a message that the loaded rows never have', async () => {
    const fetchMock = stubServer({ size: 100 });
    const { hook, settle } = setup({ messages: range(90, 99) });
    await waitFor(() => expect(hook.result.current.complete).toBe(true));
    await settle();
    hook.rerender({ messages: [...range(90, 99), { ...message(120), role: 'assistant' }] });
    await settle();
    expect(urls(fetchMock).map((url) => url.split('?')[1])).toEqual([undefined, 'after=99']);
  });

  it.each<[string, () => Response]>([
    ['a 404', () => new Response('{}', { status: 404 })],
    ['a harness without an index', () => Response.json({ supported: false, transcript: null, complete: true, rows: [] })],
    ['a failed read', () => new Response('{}', { status: 500 })],
  ])('has no rows after %s, and does not ask again', async (_name, answer) => {
    const fetchMock = vi.fn(async () => answer());
    vi.stubGlobal('fetch', fetchMock);
    const { hook, settle } = setup({});
    await waitFor(() => expect(hook.result.current.wasRead).toBe(true));
    hook.rerender({ messages: range(450, 500) });
    await settle();
    expect(hook.result.current).toMatchObject({ rows: [], complete: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('reads the agents path for an agent session', async () => {
    const fetchMock = stubServer({ size: 5 });
    const { hook } = setup({ agentId: 'agent-pan-1' });
    await waitFor(() => expect(hook.result.current.complete).toBe(true));
    expect(urls(fetchMock)).toEqual(['/api/agents/agent-pan-1/conversation/outline']);
  });

  it('waits for the first messages and for the column, and can be asked before', async () => {
    const fetchMock = stubServer({ size: 5 });
    const { hook, settle } = setup({ enabled: false });
    hook.rerender({ enabled: true, messages: [] });
    await settle();
    expect(fetchMock).not.toHaveBeenCalled();
    hook.rerender({ enabled: false });
    let rows: readonly OutlineRow[] = [];
    await act(async () => { rows = await hook.result.current.load(); });
    expect(rows).toHaveLength(5);
  });
});
