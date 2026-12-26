import { afterEach, describe, expect, it, vi } from 'vitest';
import { installPollPause, PAUSE_LIMIT_MS, pausePolls, type PauseChannel, type PauseMessage, type PollPauseTarget } from '../pollPause';

interface Sent { url: string; signal: AbortSignal | null; answer: () => void; fail: () => void }
let uninstall = () => {};
/** The channels of the open tabs. Like a browser, a message reaches every tab but its sender. */
let tabs: PauseChannel[] = [];
afterEach(() => {
  uninstall();
  tabs = [];
  vi.useRealTimers();
});

function openChannel(): PauseChannel {
  const channel: PauseChannel = {
    onmessage: null,
    postMessage: (data: PauseMessage) => {
      for (const tab of tabs) if (tab !== channel) tab.onmessage?.call(tab as BroadcastChannel, { data } as MessageEvent);
    },
    close: () => { tabs = tabs.filter((tab) => tab !== channel); },
  };
  tabs.push(channel);
  return channel;
}

function page(protocol = 'http:') {
  const sent: Sent[] = [];
  const target: PollPauseTarget = {
    location: { origin: `${protocol}//localhost:3011`, protocol },
    fetch: vi.fn((input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
      sent.push({ url: String(input), signal: init?.signal ?? null, answer: () => resolve(new Response('{}')), fail: () => reject(new TypeError('Failed to fetch')) });
    })) as unknown as typeof fetch,
  };
  uninstall = installPollPause(target, openChannel);
  const firstRead = async (url: string) => {
    const read = target.fetch(url);
    sent.at(-1)!.answer();
    await read;
  };
  return { target, sent, firstRead };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

describe('pollPause', () => {
  it('stops an open poll for an upload and sends it again afterwards, unseen by its caller', async () => {
    const { target, sent, firstRead } = page();
    await firstRead('/api/list');
    const poll = target.fetch('/api/list');
    const resume = pausePolls();
    expect(sent[1]!.signal!.aborted).toBe(true);
    const held = target.fetch('/api/list');
    await settle();
    expect(sent).toHaveLength(2);

    resume();
    await settle();
    expect(sent).toHaveLength(4);
    sent[2]!.answer();
    sent[3]!.answer();
    await expect(Promise.all([poll, held])).resolves.toHaveLength(2);
  });

  it('stops the polls of every tab, because all tabs share the connections', async () => {
    const other = page();
    const uploading = page(); // installed last, so `pausePolls` is this tab's
    for (const tab of [other, uploading]) {
      await tab.firstRead('/api/list');
      void tab.target.fetch('/api/list');
    }
    const [one, two] = [pausePolls(), pausePolls()];
    expect([other, uploading].map(({ sent }) => sent[1]!.signal!.aborted)).toEqual([true, true]);
    one();
    await settle();
    expect(other.sent).toHaveLength(2);
    two();
    await settle();
    expect([other, uploading].map(({ sent }) => sent.length)).toEqual([3, 3]);
  });

  it('goes on by itself when the uploading tab is gone', async () => {
    vi.useFakeTimers();
    const other = page();
    page();
    await other.firstRead('/api/list');
    void other.target.fetch('/api/list');
    pausePolls(); // never resumed
    await vi.advanceTimersByTimeAsync(PAUSE_LIMIT_MS - 1);
    expect(other.sent).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(other.sent).toHaveLength(3);
  });

  it('never holds the probes that say whether the server is reachable', async () => {
    const { target, sent, firstRead } = page();
    await firstRead('/api/health');
    await firstRead('/api/version');
    const resume = pausePolls();
    void target.fetch('/api/health', { cache: 'no-store' });
    void target.fetch('/api/version');
    expect(sent.map(({ url }) => url)).toEqual(['/api/health', '/api/version', '/api/health', '/api/version']);
    resume();
  });

  it('lets a caller leave while its poll is held', async () => {
    const { target, sent, firstRead } = page();
    await firstRead('/api/list');
    const resume = pausePolls();
    const caller = new AbortController();
    const held = target.fetch('/api/list', { signal: caller.signal });
    caller.abort(new Error('left'));
    await expect(held).rejects.toThrow('left');
    resume();
    await settle();
    expect(sent).toHaveLength(1);
  });

  it('never touches the first read of anything, a write, or another host', async () => {
    const { target, sent } = page();
    const requests = [target.fetch('/api/new'), target.fetch('/api/list', { method: 'POST' }), target.fetch('https://example.com/api/x')];
    const resume = pausePolls();
    requests.push(target.fetch('/api/other'));
    expect(sent).toHaveLength(4);
    expect(sent.some(({ signal }) => signal?.aborted)).toBe(false);
    for (const { answer } of sent) answer();
    await Promise.all(requests);
    resume();
  });

  it('keeps the caller\'s own abort and a real failure', async () => {
    const { target, sent, firstRead } = page();
    await firstRead('/api/list');
    const caller = new AbortController();
    const given = target.fetch('/api/list', { signal: caller.signal });
    caller.abort(new Error('left'));
    await expect(given).rejects.toThrow('left');
    const failed = target.fetch('/api/list');
    await settle();
    sent.at(-1)!.fail();
    await expect(failed).rejects.toThrow('Failed to fetch');
  });

  it('goes on only when the last of several uploads has started, and does nothing over HTTPS', async () => {
    const { target, sent, firstRead } = page();
    await firstRead('/api/list');
    const [one, two] = [pausePolls(), pausePolls()];
    void target.fetch('/api/list');
    one();
    one();
    await settle();
    expect(sent).toHaveLength(1);
    two();
    await settle();
    expect(sent).toHaveLength(2);
    uninstall();

    const secure = page('https:');
    await secure.firstRead('/api/list');
    void secure.target.fetch('/api/list');
    pausePolls();
    expect(secure.sent[1]!.signal).toBeNull();
  });
});
