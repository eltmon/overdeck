/** PAN-7679 WI-1: stars on the page: at once, back on a failure, and never undone by an older answer. */
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const toastError = vi.hoisted(() => vi.fn());
vi.mock('sonner', () => ({ toast: { error: toastError } }));

import { applyProjectPersonal, useProjectPersonal, useToggleProjectStar, type ProjectPersonalBody } from '../projectPersonal';

const body = (stars: string[] = [], lastUsed: Record<string, number> = {}): ProjectPersonalBody => ({ stars, lastUsed, open: [], asleep: {}, tags: {}, filters: [] });

let client: QueryClient;
let readAnswer: () => Promise<Response>;
/** Star requests that wait for the test's answer, oldest first. */
let saves: { change: unknown; answer: (response: Response) => void }[];

function renderStars() {
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  return renderHook(() => ({ personal: useProjectPersonal(true), toggle: useToggleProjectStar() }), { wrapper });
}
async function answerNext(response: Response) {
  await waitFor(() => expect(saves.length).toBeGreaterThan(0));
  await act(async () => saves.shift()!.answer(response));
}

beforeEach(() => {
  client = new QueryClient();
  client.setQueryData(['registered-projects'], [{ key: 'od', name: 'Overdeck', path: '/p/od' }, { key: 'myn', path: '/p/myn' }]);
  readAnswer = async () => Response.json(body());
  saves = [];
  toastError.mockClear();
  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
    if (url === '/api/registered-projects/personal') return readAnswer();
    if (url === '/api/registered-projects/personal/star') {
      return new Promise<Response>((answer) => saves.push({ change: JSON.parse(String(init?.body)), answer }));
    }
    throw new Error(`unexpected request ${url}`);
  }));
});
afterEach(() => {
  cleanup();
  client.clear();
  vi.unstubAllGlobals();
});

describe('stars', () => {
  it('shows a star at once and keeps what the server answers', async () => {
    const { result } = renderStars();
    await waitFor(() => expect(result.current.personal.settled).toBe(true));
    act(() => result.current.toggle('od', true));
    await waitFor(() => expect(result.current.personal.stars).toEqual(new Set(['od'])));
    await waitFor(() => expect(saves[0]?.change).toEqual({ key: 'od', starred: true }));
    await answerNext(Response.json(body(['od', 'myn'], { od: 5 })));
    await waitFor(() => expect(result.current.personal.stars).toEqual(new Set(['od', 'myn'])));
    expect(result.current.personal.lastUsed).toEqual({ od: 5 });
  });

  it('puts the star back and says so when the save fails', async () => {
    readAnswer = async () => Response.json(body(['myn']));
    const { result } = renderStars();
    await waitFor(() => expect(result.current.personal.settled).toBe(true));
    act(() => result.current.toggle('od', true));
    await waitFor(() => expect(result.current.personal.stars.has('od')).toBe(true));
    await answerNext(new Response('{}', { status: 500 }));
    await waitFor(() => expect(result.current.personal.stars).toEqual(new Set(['myn'])));
    expect(toastError).toHaveBeenCalledWith('Could not save the star.');
    expect(result.current.personal.canStar('od')).toBe(true);
  });

  it('ignores an older answer while a star is being saved, from a note and from a read', async () => {
    const { result } = renderStars();
    await waitFor(() => expect(result.current.personal.settled).toBe(true));
    act(() => result.current.toggle('od', true));
    await waitFor(() => expect(saves).toHaveLength(1));
    act(() => applyProjectPersonal(client, body()));
    await act(() => client.refetchQueries({ queryKey: ['project-personal'] }));
    expect(result.current.personal.stars).toEqual(new Set(['od']));
    await answerNext(Response.json(body(['od'])));
    await waitFor(() => expect(client.isMutating()).toBe(0));
    act(() => applyProjectPersonal(client, body([], { od: 7 })));
    await waitFor(() => expect(result.current.personal.lastUsed).toEqual({ od: 7 }));
  });

  it('saves two quick stars one after another and shows both all the time', async () => {
    const { result } = renderStars();
    await waitFor(() => expect(result.current.personal.settled).toBe(true));
    act(() => { result.current.toggle('od', true); result.current.toggle('myn', true); });
    await waitFor(() => expect(result.current.personal.stars).toEqual(new Set(['od', 'myn'])));
    expect(saves).toHaveLength(1);
    await answerNext(Response.json(body(['od'])));
    expect(result.current.personal.stars).toEqual(new Set(['od', 'myn']));
    await answerNext(Response.json(body(['od', 'myn'])));
    await waitFor(() => expect(client.isMutating()).toBe(0));
    expect(result.current.personal.stars).toEqual(new Set(['od', 'myn']));
  });

  it('shows what the server has after a star and its removal both failed', async () => {
    const { result } = renderStars();
    await waitFor(() => expect(result.current.personal.settled).toBe(true));
    act(() => { result.current.toggle('od', true); result.current.toggle('od', false); });
    await answerNext(new Response('{}', { status: 500 }));
    await answerNext(new Response('{}', { status: 500 }));
    await waitFor(() => expect(client.isMutating()).toBe(0));
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(toastError).toHaveBeenCalledTimes(2);
    expect(result.current.personal.stars).toEqual(new Set());
  });

  it('keeps the star after a display rename, because it belongs to the key', async () => {
    readAnswer = async () => Response.json(body(['od']));
    const { result } = renderStars();
    await waitFor(() => expect(result.current.personal.settled).toBe(true));
    act(() => { client.setQueryData(['registered-projects'], [{ key: 'od', name: 'Renamed', path: '/p/od' }]); });
    expect(result.current.personal.stars.has('od')).toBe(true);
    expect(result.current.personal.canStar('od')).toBe(true);
  });
});

it('fills what an older server does not send (PAN-7684)', async () => {
  readAnswer = async () => Response.json({ stars: ['od'], lastUsed: {}, open: [] });
  const { result } = renderStars();
  await waitFor(() => expect(result.current.personal.stars).toEqual(new Set(['od'])));
  expect(result.current.personal).toMatchObject({ asleep: {}, tags: {}, filters: [] });
});

describe('canStar', () => {
  it('is false for a row that is not a registered project', async () => {
    const { result } = renderStars();
    await waitFor(() => expect(result.current.personal.canStar('od')).toBe(true));
    expect(result.current.personal.canStar('Overdeck')).toBe(false);
  });

  it.each([401, 403, 404])('is false for every project after a %i', async (status) => {
    readAnswer = async () => new Response('{}', { status });
    const { result } = renderStars();
    await waitFor(() => expect(result.current.personal.settled).toBe(true));
    expect(result.current.personal.canStar('od')).toBe(false);
  });
});
