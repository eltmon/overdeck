/** PAN-7121 WI-5: the handoff outcome watcher (FR-7). */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { watchHandoffOutcome } from '../handoffOutcome';

const fetchMock = vi.fn();

function answer(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

beforeEach(() => {
  vi.useFakeTimers();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('watchHandoffOutcome', () => {
  it('reads by name after pollMs and reports a 410 reason once', async () => {
    fetchMock.mockResolvedValue(answer(410, { error: 'spawn failed', code: 'handoff-failed' }));
    const onFailed = vi.fn();
    watchHandoffOutcome('20261223-ab12', onFailed);

    await vi.advanceTimersByTimeAsync(2_999);
    expect(fetchMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock.mock.calls[0][0]).toBe('/api/conversations/20261223-ab12');
    expect(onFailed).toHaveBeenCalledWith('spawn failed');

    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onFailed).toHaveBeenCalledTimes(1);
  });

  it('reports a 404 with a generic reason', async () => {
    fetchMock.mockResolvedValue(answer(404, { error: 'Conversation not found' }));
    const onFailed = vi.fn();
    watchHandoffOutcome('gone', onFailed);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(onFailed).toHaveBeenCalledWith('The new conversation no longer exists.');
  });

  it.each([null, 'failed'])('stops with no report when the row is there with forkStatus %s', async (forkStatus) => {
    fetchMock
      .mockResolvedValueOnce(answer(200, { name: 'h', forkStatus: 'handoff' }))
      .mockResolvedValue(answer(200, { name: 'h', forkStatus }));
    const onFailed = vi.fn();
    watchHandoffOutcome('h', onFailed);
    await vi.advanceTimersByTimeAsync(3_000);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(onFailed).not.toHaveBeenCalled();
  });

  it('reads again after 3 s on other failures and stops after 15 minutes', async () => {
    fetchMock.mockResolvedValueOnce(answer(500, {})).mockRejectedValueOnce(new Error('offline')).mockResolvedValue(answer(503, {}));
    const onFailed = vi.fn();
    watchHandoffOutcome('h', onFailed);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(900_000);
    const calls = fetchMock.mock.calls.length;
    expect(calls).toBe(300);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(calls);
    expect(onFailed).not.toHaveBeenCalled();
  });
});
