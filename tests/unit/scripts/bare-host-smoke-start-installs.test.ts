import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { waitForStartInstalls } from '../../../scripts/bare-host-smoke/start-installs.mjs';

const URL = 'http://127.0.0.1:3011/api/prereqs/installs';
const LIMIT_MS = 180_000;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const report = (state: string, starting = false) =>
  json({ starting, targets: { tools: { job: { state } }, herdr: { job: { state: 'idle' } } } });

/** Starts the wait against a dashboard whose answer the test changes. */
function wait(first: () => Response | Promise<Response>) {
  const dashboard = { answer: first };
  const fetchImpl = vi.fn(async (_url: string, _init: { signal: AbortSignal }) => dashboard.answer());
  const done = vi.fn();
  void waitForStartInstalls({ url: URL, limitMs: LIMIT_MS, fetchImpl }).then(done);
  return { dashboard, fetchImpl, done };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('waitForStartInstalls (PAN-8521)', () => {
  it.each([
    ['the start is not decided', () => report('idle', true)],
    ['a job is running', () => report('running')],
    ['a job is waiting', () => report('waiting')],
  ])('stays pending while %s, and resolves ended afterwards', async (_, busy) => {
    const h = wait(busy);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.done).not.toHaveBeenCalled();
    expect(h.fetchImpl).toHaveBeenCalledTimes(6);
    expect(h.fetchImpl.mock.calls[0]![0]).toBe(URL);

    h.dashboard.answer = () => report('succeeded');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.done).toHaveBeenCalledWith({ state: 'ended', waitedMs: 6_000 });
  });

  it('counts a failed job as ended, and asks at once', async () => {
    const h = wait(() => report('failed'));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.done).toHaveBeenCalledWith({ state: 'ended', waitedMs: 0 });
  });

  it('gives up after the limit', async () => {
    const h = wait(() => report('running'));
    await vi.advanceTimersByTimeAsync(LIMIT_MS - 1);
    expect(h.done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(h.done).toHaveBeenCalledWith({ state: 'limit', waitedMs: LIMIT_MS });
  });

  it.each([
    ['400', () => json({ error: 'unknown' }, 400)],
    ['404', () => json({ error: 'not found' }, 404)],
    ['200 without targets', () => json({ ok: true })],
    ['200 that is a page', () => new Response('<!doctype html>')],
  ])('a %s means this build has no report', async (_, answer) => {
    const h = wait(answer);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.done).toHaveBeenCalledWith({ state: 'no-report', waitedMs: 0 });
  });

  it.each([
    ['a refused connection', () => Promise.reject(new TypeError('fetch failed'))],
    ['a 401', () => json({ error: 'unauthorized' }, 401)],
  ])('asks again after %s', async (_, answer) => {
    const h = wait(answer);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(h.done).not.toHaveBeenCalled();
    expect(h.fetchImpl).toHaveBeenCalledTimes(4);

    h.dashboard.answer = () => report('succeeded');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.done).toHaveBeenCalledWith({ state: 'ended', waitedMs: 4_000 });
  });

  it('gives each request 2 s and then asks again', async () => {
    const signals: AbortSignal[] = [];
    const fetchImpl = vi.fn((_url: string, { signal }: { signal: AbortSignal }) => {
      signals.push(signal);
      return new Promise<Response>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    });
    void waitForStartInstalls({ url: URL, limitMs: LIMIT_MS, fetchImpl });
    await vi.advanceTimersByTimeAsync(1_999);
    expect(signals[0]!.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1_001);
    expect(signals[0]!.aborted).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});
