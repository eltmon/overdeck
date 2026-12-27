/** PAN-7177: only a page's plain read of the list gets the changed rows alone; everybody else gets the list as before. */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ rows: [] as Array<Record<string, unknown>>, isolated: false }));
vi.mock('../../services/conversation-list-merged.js', async (importOriginal) => ({
  ...(await importOriginal<object>()), getMergedConversationList: async () => state.rows.map((row) => ({ ...row })),
}));
vi.mock('../../isolated-agent-fence.js', async (importOriginal) => ({
  ...(await importOriginal<object>()), isolatedCallerOf: () => (state.isolated ? { agentId: 'agent-pan-1', agentKind: 'agent' } : null),
}));
const served = vi.hoisted(() => vi.fn());
vi.mock('../../services/page-status-wake.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/page-status-wake.js')>();
  served.mockImplementation(actual.servedPageAnswer);
  return { ...actual, servedPageAnswer: served };
});
// It takes what a route served, so the route runs with the real comparison.
await import('../../services/page-status.js');
const { conversationsRouteLayer } = await import('../conversations.js');

const HEADER = 'x-overdeck-list-mark';
async function read(mark?: string, query = '') {
  const request = HttpServerRequest.fromWeb(new Request(`http://127.0.0.1:3011/api/conversations${query}`, {
    headers: { origin: 'http://localhost:3011', ...(mark ? { [HEADER]: mark } : {}) },
  }));
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
    HttpRouter.toHttpEffect(conversationsRouteLayer),
    (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, request),
  ))) as unknown as { status: number; headers: Record<string, string>; body: { body: Uint8Array } };
  expect(response.status).toBe(200);
  return { mark: response.headers[HEADER] ?? null, body: JSON.parse(new TextDecoder().decode(response.body.body)) as unknown };
}

describe('GET /api/conversations with a mark', () => {
  beforeEach(() => {
    state.isolated = false;
    served.mockClear();
    state.rows = [{ name: 'a', title: 'A', pendingQuestionPrompt: 'secret?' }, { name: 'b', title: 'B' }];
  });

  it('answers a page with the whole list, then with what changed', async () => {
    const first = await read('new');
    expect(first.body).toEqual(state.rows);
    state.rows[1]!['title'] = 'renamed';
    const second = await read(first.mark!);
    expect(second.body).toEqual({ changed: [{ name: 'b', title: 'renamed' }] });
    expect((await read(second.mark!)).body).toEqual({ changed: [] });
  });

  it('answers a client without the header, and one with a query, as before', async () => {
    const { mark } = await read('new');
    expect(await read()).toEqual({ mark: null, body: state.rows });
    expect(await read(mark!, '?linked=0')).toEqual({ mark: null, body: state.rows });
  });

  it('never gives an isolated agent a mark, or a row with a pending question', async () => {
    const { mark } = await read('new');
    state.isolated = true;
    expect(await read(mark!)).toEqual({ mark: null, body: [{ name: 'a', title: 'A' }, { name: 'b', title: 'B' }] });
  });

  it('records the whole list as served, with and without a mark, and never one with a query or for an isolated agent (PAN-7515)', async () => {
    const before = Date.now();
    const { mark } = await read('new');
    await read(mark!);
    await read();
    expect(served.mock.calls.map(([name]) => name as unknown)).toEqual(['conversations', 'conversations', 'conversations']);
    const [, data, readAt] = served.mock.calls[1] as [string, () => unknown, number];
    expect(data()).toEqual(state.rows);
    expect(readAt).toBeGreaterThanOrEqual(before);

    served.mockClear();
    await read(mark!, '?linked=0');
    await read(undefined, '?limit=5');
    state.isolated = true;
    await read(mark!);
    expect(served).not.toHaveBeenCalled();
  });

  it('answers a list whose mark cannot be computed (PAN-7515)', async () => {
    state.rows = [{ name: 'a' }, { name: 'a' }];
    expect((await read()).body).toEqual(state.rows);
    expect(served).toHaveBeenCalledTimes(1);
  });
});
