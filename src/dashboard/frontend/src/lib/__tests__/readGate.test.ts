import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installReadGate, MAX_OPEN_READS, READ_LIMIT_MS, SHARED_WAIT_MS, type ReadGateTarget } from '../readGate';

interface Sent { url: string; method: string; signal: AbortSignal | null; answer: (body?: string) => void; fail: (error: unknown) => void }

/** One tab: its network, and every request that reached it. Like a browser, an abort rejects the request. */
function tab(protocol = 'http:', locks?: Pick<LockManager, 'request'>) {
  const sent: Sent[] = [];
  const network = vi.fn((input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
    const signal = init?.signal ?? null;
    signal?.addEventListener('abort', () => reject(signal.reason));
    sent.push({
      url: String(input), method: init?.method ?? 'GET', signal,
      answer: (body = '{}') => resolve(new Response(body)), fail: reject,
    });
  }));
  const target = { fetch: network as unknown as typeof fetch, location: { origin: `${protocol}//localhost:3011`, protocol } } satisfies ReadGateTarget;
  installReadGate(target, locks);
  return { target, sent, urls: () => sent.map(({ url }) => url) };
}

/** The browser's exclusive locks: one holder per name, first come first served, shared by every tab. */
function lockManager(): Pick<LockManager, 'request'> {
  const held = new Set<string>();
  const queue: Array<{ name: string; grant: () => void }> = [];
  const next = () => {
    const index = queue.findIndex(({ name }) => !held.has(name));
    if (index >= 0) queue.splice(index, 1)[0]!.grant();
  };
  const request = (name: string, options: LockOptions, callback: (lock: Lock) => unknown) => new Promise((resolve, reject) => {
    const entry = {
      name,
      grant: () => {
        held.add(name);
        void Promise.resolve(callback({ name, mode: 'exclusive' })).then((value) => { held.delete(name); resolve(value); next(); });
      },
    };
    options.signal?.addEventListener('abort', () => {
      const index = queue.indexOf(entry);
      if (index < 0) return;
      queue.splice(index, 1);
      reject(options.signal!.reason);
    });
    queue.push(entry);
    queueMicrotask(next);
  });
  return { request: request as LockManager['request'] };
}

const settle = () => vi.advanceTimersByTimeAsync(0);
const quiet = (promise: Promise<unknown>) => { promise.catch(() => {}); return promise; };

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('readGate', () => {
  it('sends a message and a cancel at once while every read hangs', async () => {
    const { target, sent, urls } = tab();
    for (let poll = 0; poll < 10; poll += 1) quiet(target.fetch(`/api/poll/${poll}`));
    await settle();
    expect(urls()).toHaveLength(MAX_OPEN_READS);

    const message = target.fetch('/api/conversations/a/message', { method: 'POST', body: '{}' });
    expect(sent.at(-1)).toMatchObject({ url: '/api/conversations/a/message', method: 'POST' });
    sent.at(-1)!.answer('sent');
    await expect(message.then((response) => response.text())).resolves.toBe('sent');
  });

  it('opens the next read when one answers, fails, or is given up after its limit', async () => {
    const { target, sent, urls } = tab();
    const reads = Array.from({ length: 7 }, (_, poll) => quiet(target.fetch(`/api/poll/${poll}`)));
    await settle();
    sent[0]!.answer();
    sent[1]!.fail(new TypeError('Failed to fetch'));
    await settle();
    expect(urls()).toHaveLength(6);
    await expect(reads[1]).rejects.toThrow('Failed to fetch');

    await vi.advanceTimersByTimeAsync(READ_LIMIT_MS);
    await expect(reads[2]).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(urls()).toHaveLength(7);
  });

  it('never opens the same read twice; the waiting callers share one new read', async () => {
    const { target, sent, urls } = tab();
    const first = target.fetch('/api/list');
    const later = [target.fetch('/api/list'), target.fetch('/api/list')];
    quiet(target.fetch('/api/other'));
    await settle();
    expect(urls()).toEqual(['/api/list', '/api/other']);

    sent[0]!.answer('old');
    await expect(first.then((response) => response.text())).resolves.toBe('old');
    await settle();
    expect(urls()).toEqual(['/api/list', '/api/other', '/api/list']);
    sent[2]!.answer('new');
    await expect(Promise.all(later.map(async (read) => (await read).text()))).resolves.toEqual(['new', 'new']);
  });

  it('ends one caller\'s wait on its abort, and the request when no caller is left', async () => {
    const { target, sent, urls } = tab();
    quiet(target.fetch('/api/list'));
    const one = new AbortController();
    const two = new AbortController();
    const reads = [one, two].map(({ signal }) => quiet(target.fetch('/api/list', { signal })));
    await settle();
    one.abort(new Error('left'));
    await expect(reads[0]).rejects.toThrow('left');
    sent[0]!.answer();
    await settle();
    expect(urls()).toHaveLength(2);
    two.abort(new Error('left too'));
    await expect(reads[1]).rejects.toThrow('left too');
    expect(sent[1]!.signal!.aborted).toBe(true);
  });

  it('drops a waiting read that nobody wants any more', async () => {
    const { target, sent, urls } = tab();
    for (let poll = 0; poll < MAX_OPEN_READS; poll += 1) quiet(target.fetch(`/api/poll/${poll}`));
    const gone = new AbortController();
    quiet(target.fetch('/api/unwanted', { signal: gone.signal }));
    gone.abort();
    await settle();
    sent[0]!.answer();
    await settle();
    expect(urls()).not.toContain('/api/unwanted');
  });

  it('shares the limit between tabs, so two busy tabs still leave room for a send', async () => {
    const locks = lockManager();
    const a = tab('http:', locks);
    const b = tab('http:', locks);
    for (let poll = 0; poll < 5; poll += 1) {
      quiet(a.target.fetch(`/api/a/${poll}`));
      quiet(b.target.fetch(`/api/b/${poll}`));
    }
    await vi.advanceTimersByTimeAsync(10);
    expect(a.sent.length + b.sent.length).toBe(MAX_OPEN_READS);

    [...a.sent, ...b.sent][0]!.answer();
    await vi.advanceTimersByTimeAsync(10);
    expect(a.sent.length + b.sent.length).toBe(MAX_OPEN_READS + 1);
  });

  it('does not wait for ever for a paused tab that holds every shared place', async () => {
    const locks = lockManager();
    for (let place = 0; place < MAX_OPEN_READS; place += 1) {
      quiet(locks.request(`overdeck-read-${place}`, {}, () => new Promise(() => {})) as Promise<unknown>);
    }
    await settle();
    const { target, sent, urls } = tab('http:', locks);
    const reads = Array.from({ length: 6 }, (_, poll) => quiet(target.fetch(`/api/poll/${poll}`)));
    await vi.advanceTimersByTimeAsync(SHARED_WAIT_MS - 1);
    expect(urls()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(urls()).toHaveLength(MAX_OPEN_READS);
    sent[0]!.answer('late but here');
    await expect(reads[0]!.then((response) => (response as Response).text())).resolves.toBe('late but here');
  });

  it('sends the server probes at once while every read hangs', async () => {
    const { target, urls } = tab();
    for (let poll = 0; poll < 6; poll += 1) quiet(target.fetch(`/api/poll/${poll}`));
    await settle();
    quiet(target.fetch('/api/health', { cache: 'no-store' }));
    quiet(target.fetch('/api/version'));
    expect(urls().slice(MAX_OPEN_READS)).toEqual(['/api/health', '/api/version']);
  });

  it('limits one tab when the browser refuses locks', async () => {
    const { target, urls } = tab('http:', { request: (() => Promise.reject(new DOMException('no', 'SecurityError'))) as LockManager['request'] });
    for (let poll = 0; poll < 6; poll += 1) quiet(target.fetch(`/api/poll/${poll}`));
    await settle();
    expect(urls()).toHaveLength(MAX_OPEN_READS);
  });

  it('leaves other hosts, page files and an HTTPS page alone', async () => {
    const { target, urls } = tab();
    for (let n = 0; n < 6; n += 1) {
      quiet(target.fetch(`https://example.com/api/${n}`));
      quiet(target.fetch(`/assets/${n}.js`));
    }
    expect(urls()).toHaveLength(12);
    const secure = tab('https:');
    for (let poll = 0; poll < 8; poll += 1) quiet(secure.target.fetch(`/api/poll/${poll}`));
    expect(secure.urls()).toHaveLength(8);
  });
});
