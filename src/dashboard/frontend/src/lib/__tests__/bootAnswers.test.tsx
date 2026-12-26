/** PAN-7440: the small statuses of a page start come from two bundles, and each reader falls back to its own route. */
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_QUERY_CLIENT_OPTIONS } from '../queryClientOptions';

const STATUS = '/api/page-status?small=1';
const FEEDS = '/api/needs-you/feeds';
const MINT = '/api/dashboard/session';
const DEACON = '/api/deacon/pause';
const REQUESTS = '/api/agent-requests';

describe('boot answers', () => {
  let asked: string[];
  let answers: Record<string, () => Response | Promise<Response>>;
  let client: QueryClient;

  beforeEach(() => {
    vi.resetModules();
    window.history.replaceState(null, '', 'http://localhost:3000/');
    asked = [];
    answers = {
      [MINT]: () => Response.json({ csrfToken: 't' }),
      [STATUS]: () => Response.json({ revision: 1, feeds: { deaconPause: { paused: true } }, ages: {}, unanswered: [] }),
      [FEEDS]: () => Response.json({ revision: 1, feeds: { agentRequests: { requests: [{ id: 'r1' }] } }, unanswered: [] }),
      [DEACON]: () => Response.json({ paused: false }),
      [REQUESTS]: () => Response.json({ requests: [{ id: 'own' }] }),
    };
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      const { pathname, search } = new URL(input, 'http://localhost:3000');
      asked.push(pathname + search);
      return (await answers[pathname + search]?.()) ?? Response.json([]);
    }));
    client = new QueryClient({ defaultOptions: DEFAULT_QUERY_CLIENT_OPTIONS });
  });
  afterEach(() => {
    client.clear();
    vi.unstubAllGlobals();
  });

  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const boot = async () => {
    const { startBootRequests } = await import('../bootRequests');
    startBootRequests(client, { pathname: '/', search: '', hash: '' });
  };
  /** Two readers as the page has them: one of each bundle. */
  const readers = () => renderHook(() => ({
    deacon: useQuery({ queryKey: ['deacon', 'pause'], queryFn: async () => (await fetch(DEACON)).json(), staleTime: 5_000 }),
    requests: useQuery({ queryKey: ['agent-requests'], queryFn: async () => ((await (await fetch(REQUESTS)).json()) as { requests: unknown[] }).requests }),
  }), { wrapper });
  const own = () => asked.filter((path) => path === DEACON || path === REQUESTS);
  const settledWith = (view: ReturnType<typeof readers>, deacon: unknown, requests: unknown) => waitFor(() => {
    expect(view.result.current.deacon.data).toEqual(deacon);
    expect(view.result.current.requests.data).toEqual(requests);
  });

  it('answers a mounted reader and one that mounts later, without a request of their own', async () => {
    await boot();
    const first = readers();
    await settledWith(first, { paused: true }, [{ id: 'r1' }]);
    const later = readers();
    expect(later.result.current.deacon.data).toEqual({ paused: true });
    await settledWith(later, { paused: true }, [{ id: 'r1' }]);
    expect(own()).toEqual([]);
    expect(asked.filter((path) => path === STATUS || path === FEEDS)).toEqual([STATUS, FEEDS]);
  });

  it.each([
    ['lacks a feed', () => Response.json({ revision: 1, feeds: {}, unanswered: ['deaconPause'] }), () => Response.json({ revision: 1, feeds: { agentRequests: { requests: 'none' } } })],
    ['fails', () => new Response('starting', { status: 503 }), () => new Response('starting', { status: 503 })],
    ['does not answer', () => Promise.reject(new TypeError('Failed to fetch')), () => Promise.reject(new TypeError('Failed to fetch'))],
    ['has another shape', () => Response.json(null), () => Response.json([])],
  ])('a bundle that %s sends each reader to its own route once', async (_case, status, feeds) => {
    answers[STATUS] = status;
    answers[FEEDS] = feeds;
    await boot();
    await settledWith(readers(), { paused: false }, [{ id: 'own' }]);
    expect(own().sort()).toEqual([REQUESTS, DEACON]);
  });

  it('a bundle refused before the session exists sends each reader to its own route once, after the mint', async () => {
    let mint!: (response: Response) => void;
    answers[MINT] = () => new Promise((resolve) => { mint = resolve; });
    answers[STATUS] = answers[FEEDS] = () => new Response(null, { status: 401 });
    await boot();
    const view = readers();
    await waitFor(() => expect(view.result.current.deacon.status).toBe('error'));
    expect(own()).toEqual([]);
    mint(Response.json({ csrfToken: 't' }));
    await settledWith(view, { paused: false }, [{ id: 'own' }]);
    expect(own().sort()).toEqual([REQUESTS, DEACON]);
  });
});
