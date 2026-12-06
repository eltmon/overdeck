/**
 * PAN-6152 WI-13: the Skills page's live-load notice.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'test' })),
}));

import { LiveLoadNotice } from './LiveLoadNotice';
import { runLimited } from './liveLoad';

type Conv = { name: string; title: string | null; harness: string; apply: 'hot' | 'restart' };

let conversations: Conv[];
let outcomes: Record<string, unknown>;
let posts: Array<{ url: string; body: string }>;

beforeEach(() => {
  posts = [];
  outcomes = {};
  conversations = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      posts.push({ url, body: String(init.body) });
      const name = decodeURIComponent(url.split('/')[3] ?? '');
      const answer = outcomes[name] ?? { outcome: 'hot' };
      const ok = !(answer as { error?: string }).error;
      return { ok, status: ok ? 200 : 409, json: async () => (ok ? { ...(answer as object), added: [], warnings: [] } : answer) };
    }
    return { ok: true, status: 200, json: async () => ({ conversations }) };
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function renderNotice(props: { projectKey?: string; issueId?: string } = {}) {
  const onDismiss = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <LiveLoadNotice {...props} onDismiss={onDismiss} />
    </QueryClientProvider>,
  );
  return { onDismiss };
}

describe('LiveLoadNotice (PAN-6152)', () => {
  it('refreshes each hot conversation once and none for Codex, with one line per answer', async () => {
    conversations = [
      { name: 'a', title: null, harness: 'claude-code', apply: 'hot' },
      { name: 'b', title: null, harness: 'claude-code', apply: 'hot' },
      { name: 'c', title: 'Codex work', harness: 'codex', apply: 'restart' },
    ];
    outcomes = { a: { outcome: 'hot' }, b: { outcome: 'unchanged' } };
    renderNotice({ projectKey: 'p1' });

    const button = await screen.findByRole('button', { name: 'Load into 2 running conversations now' });
    expect(screen.getByText('Codex work needs a restart to load it.')).toBeTruthy();
    expect(vi.mocked(fetch).mock.calls[0]?.[0]).toBe('/api/skills/running-conversations?project=p1');

    fireEvent.click(button);
    await waitFor(() => expect(screen.getByText('Loaded into a.')).toBeTruthy());
    await waitFor(() => expect(screen.getByText('b already has this.')).toBeTruthy());
    expect(posts.map(post => post.url).sort()).toEqual(['/api/conversations/a/skills', '/api/conversations/b/skills']);
    expect(posts.every(post => post.body === '{"refresh":true}')).toBe(true);
  });

  it('shows an error line for a refused refresh', async () => {
    conversations = [{ name: 'a', title: 'Alpha', harness: 'claude-code', apply: 'hot' }];
    outcomes = { a: { error: 'Waiting: the agent needs a permission answer first' } };
    renderNotice();
    fireEvent.click(await screen.findByRole('button', { name: 'Load into 1 running conversation now' }));
    await waitFor(() => expect(screen.getByText('Alpha: Waiting: the agent needs a permission answer first')).toBeTruthy());
  });

  it('shows only the next-launch sentence with no running conversations, and dismisses', async () => {
    const { onDismiss } = renderNotice();
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalled());
    expect(screen.getByText('Running conversations get this change at their next launch.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Load into/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});

describe('runLimited', () => {
  it('never runs more than the limit at once and reports every result', async () => {
    let active = 0;
    let peak = 0;
    const releases: Array<() => void> = [];
    const results: number[] = [];
    const done = runLimited([1, 2, 3, 4, 5], 3, async item => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise<void>(resolve => releases.push(resolve));
      active -= 1;
      return item * 10;
    }, (_item, result) => results.push(result));

    for (let round = 0; round < 5; round += 1) {
      await Promise.resolve();
      await Promise.resolve();
      releases.shift()?.();
    }
    await done;
    expect(peak).toBe(3);
    expect(results.sort((a, b) => a - b)).toEqual([10, 20, 30, 40, 50]);
  });
});
