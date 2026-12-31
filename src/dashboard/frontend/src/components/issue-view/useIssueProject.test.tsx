/** PAN-8168 (WI-1): what is known about the project of an issue, with the retries of the real page. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { recoveryRetryDelayMs } from '../../lib/queryRecovery';
import { recordStatusBeside, useIssueProject } from './useIssueProject';

const OVERDECK = { key: 'overdeck', name: 'Overdeck', path: '/p', issuePrefixes: ['PAN'] };
const SHARER = { key: 'other', name: 'Other', path: '/o', issuePrefixes: ['PAN'] };
const held = () => new Promise<Response>(() => {});
const failure = async () => new Response(null, { status: 500 });

let answerList: () => Promise<Response>;
let answerHomes: () => Promise<Response>;
const requests: string[] = [];
const sent = (path: string) => requests.filter((url) => url === path).length;

function show(issueId: string | null = 'PAN-1') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryDefaults(['registered-projects'], { retry: 5, retryDelay: recoveryRetryDelayMs });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  return { client, ...renderHook(({ id }) => useIssueProject(id), { wrapper, initialProps: { id: issueId } }) };
}
const pass = (ms = 10) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

beforeEach(() => {
  vi.useFakeTimers();
  requests.length = 0;
  answerList = async () => Response.json([OVERDECK]);
  answerHomes = async () => Response.json({ shared: {}, homes: {} });
  vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
    const url = String(input);
    requests.push(url);
    return url === '/api/issue-homes' ? answerHomes() : answerList();
  }));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('useIssueProject', () => {
  it('is reading, then known for an issue of a project and none for another one', async () => {
    const { result, rerender } = show();
    expect(result.current).toMatchObject({ state: 'reading', asking: true });
    await pass();
    expect(result.current).toMatchObject({ state: 'known', asking: false });
    rerender({ id: 'ZZZ-1' });
    expect(result.current.state).toBe('none');
    rerender({ id: null });
    expect(result.current.state).toBe('none');
  });

  it('is failed from the first failed attempt until data arrives, also through a new read', async () => {
    answerList = failure;
    const { client, result } = show();
    await pass();
    expect(result.current).toMatchObject({ state: 'failed', asking: false });
    await pass(31_000);
    expect(sent('/api/registered-projects')).toBe(6);
    expect(result.current.state).toBe('failed');

    let answer: (response: Response) => void = () => {};
    answerList = () => new Promise((resolve) => { answer = resolve; });
    act(() => { void client.invalidateQueries({ queryKey: ['registered-projects'] }); });
    await pass();
    expect(result.current).toMatchObject({ state: 'failed', asking: true });
    answer(Response.json([OVERDECK]));
    await pass();
    expect(result.current).toMatchObject({ state: 'known', asking: false });
  });

  it('sends a request at once when it reads again in the pause between two attempts', async () => {
    answerList = failure;
    const { result } = show();
    await pass(1_000);
    expect(sent('/api/registered-projects')).toBe(2);
    answerList = held;
    act(() => result.current.readAgain());
    await pass();
    expect(sent('/api/registered-projects')).toBe(3);
    expect(result.current.asking).toBe(true);
  });

  it('is reading while the homes of a shared prefix are read, and failed, not none, when that read failed', async () => {
    answerList = async () => Response.json([OVERDECK, SHARER]);
    let fail: (response: Response) => void = () => {};
    answerHomes = () => new Promise((resolve) => { fail = resolve; });
    const { result } = show();
    await pass();
    expect(result.current).toMatchObject({ state: 'reading', asking: true });
    fail(new Response(null, { status: 500 }));
    await pass();
    expect(result.current).toMatchObject({ state: 'failed', asking: false });

    answerHomes = async () => Response.json({ shared: { PAN: [] }, homes: { 'PAN-1': 'other' } });
    act(() => result.current.readAgain());
    await pass();
    expect(result.current.state).toBe('known');
  });

  it('is none for a ticket of a shared prefix that has no home', async () => {
    answerList = async () => Response.json([OVERDECK, SHARER]);
    answerHomes = async () => Response.json({ shared: { PAN: [] }, homes: {} });
    const { result } = show();
    await pass();
    expect(result.current.state).toBe('none');
  });
});

it('recordStatusBeside: "not found" waits for the project, and every other status stays', () => {
  expect(recordStatusBeside('not-found', 'reading')).toBe('loading');
  expect(recordStatusBeside('not-found', 'failed')).toBe('unavailable');
  expect(recordStatusBeside('not-found', 'none')).toBe('not-found');
  expect(recordStatusBeside('not-found', 'known')).toBe('not-found');
  expect(recordStatusBeside('ready', 'failed')).toBe('ready');
  expect(recordStatusBeside('unavailable', 'reading')).toBe('unavailable');
});
