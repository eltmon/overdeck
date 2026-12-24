import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getConversationAttachments, resetComposerStore, useComposerStore } from '../composerStore';
import { MAX_ATTACHMENT_BYTES } from '../attachmentTypes';
import { useConnectionState } from '../connectionState';
import { FakeUploadXhr } from '../../test-utils/fakeUploadXhr';

const CONV = 'conv-uploads';

function add(...names: string[]): void {
  useComposerStore.getState().enqueueAttachments(CONV, names.map((name) => new File(['x'], name, { type: 'text/plain' })));
}
const card = (name: string) => getConversationAttachments(CONV).find((attachment) => attachment.file.name === name)!;
const xhrs = () => FakeUploadXhr.instances;
const tick = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers();
  resetComposerStore();
  FakeUploadXhr.instances = [];
  vi.stubGlobal('XMLHttpRequest', FakeUploadXhr);
});

afterEach(() => {
  resetComposerStore();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('upload state in the store', () => {
  it('shows queued, then uploading, then the whole percentage', () => {
    add('a.txt', 'b.txt', 'c.txt', 'd.txt');
    expect(card('a.txt').upload).toEqual({ phase: 'uploading', percent: null });
    expect(card('d.txt').upload).toEqual({ phase: 'queued', percent: null });
    xhrs()[0]!.progress(42, 100);
    expect(card('a.txt').upload).toEqual({ phase: 'uploading', percent: 42 });
  });

  it('writes nothing while the whole percentage stays the same', () => {
    add('a.txt');
    xhrs()[0]!.progress(4200, 10_000);
    const writes = vi.fn();
    const unsubscribe = useComposerStore.subscribe(writes);
    xhrs()[0]!.progress(4201, 10_000);
    xhrs()[0]!.progress(4299, 10_000);
    expect(writes).not.toHaveBeenCalled();
    xhrs()[0]!.progress(4300, 10_000);
    expect(writes).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it('clears the live state on success and on failure', async () => {
    add('a.txt', 'b.txt', 'c.txt');
    xhrs()[0]!.respond(200, '{"path":"/tmp/a.txt"}');
    xhrs()[1]!.respond(400, '{"error":"Unsupported file"}');
    xhrs()[2]!.respond(500, '');
    await tick();
    expect(card('a.txt')).toMatchObject({ serverPath: '/tmp/a.txt', error: null, upload: null });
    expect(card('b.txt')).toMatchObject({ error: 'Unsupported file', retryable: false, upload: null });
    expect(card('c.txt')).toMatchObject({ error: 'The server answered 500', retryable: true, upload: null });
  });
});

describe('removing a card', () => {
  const remove = (name: string) => useComposerStore.getState().removeAttachment(CONV, card(name).id);

  it('aborts the running request and writes no error', async () => {
    add('a.txt', 'b.txt');
    const updateAttachment = vi.spyOn(useComposerStore.getState(), 'updateAttachment');
    remove('a.txt');
    await tick();
    expect(xhrs()[0]!.aborted).toBe(true);
    expect(xhrs()[1]!.aborted).toBe(false);
    expect(updateAttachment).not.toHaveBeenCalled();
    expect(getConversationAttachments(CONV).map((attachment) => attachment.file.name)).toEqual(['b.txt']);
  });

  it('sends the queued upload when a running card is removed', async () => {
    add('a.txt', 'b.txt', 'c.txt', 'd.txt');
    expect(xhrs()).toHaveLength(3);
    remove('b.txt');
    await tick();
    expect(xhrs()).toHaveLength(4);
    expect(xhrs()[3]!.body?.get('filename')).toBe('d.txt');
  });

  it('never sends a request for a queued card', async () => {
    add('a.txt', 'b.txt', 'c.txt', 'd.txt');
    remove('d.txt');
    for (const xhr of xhrs()) xhr.respond(200, '{"path":"/tmp/x"}');
    await tick();
    expect(xhrs()).toHaveLength(3);
  });

  it('deletes the stored file when the upload succeeds in the same tick', async () => {
    const fetchMock = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', fetchMock);
    add('a.txt');
    xhrs()[0]!.respond(200, '{"path":"/tmp/a.txt"}');
    remove('a.txt');
    await tick();
    expect(fetchMock).toHaveBeenCalledWith(`/api/conversations/${CONV}/delete-image`, expect.objectContaining({
      method: 'POST', body: JSON.stringify({ path: '/tmp/a.txt' }),
    }));
    expect(getConversationAttachments(CONV)).toEqual([]);
  });
});

describe('automatic retry', () => {
  /** `/api/health` gives these answers in turn, then the last one again. */
  function stubHealth(...answers: boolean[]) {
    const fetchMock = vi.fn(async (url: string) => {
      expect(url).toBe('/api/health');
      const up = answers.length > 1 ? answers.shift() : answers[0];
      return up ? Response.json({ status: 'ok' }) : new Response('<html>Bad gateway</html>', { status: 502 });
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  afterEach(() => useConnectionState.setState({ serverReachable: true }));

  it('sends a stalled upload once more, at once', async () => {
    add('a.txt');
    await vi.advanceTimersByTimeAsync(15_000);
    expect(xhrs()).toHaveLength(2);
    expect(card('a.txt').upload).toEqual({ phase: 'retrying', percent: null });
    xhrs()[1]!.progress(42, 100);
    expect(card('a.txt').upload).toEqual({ phase: 'retrying', percent: 42 });
    xhrs()[1]!.respond(200, '{"path":"/tmp/a.txt"}');
    await tick();
    expect(card('a.txt')).toMatchObject({ serverPath: '/tmp/a.txt', error: null, upload: null });
  });

  it('fails after the second stall, at 30 s, with two requests', async () => {
    add('a.txt');
    await vi.advanceTimersByTimeAsync(29_999);
    expect(card('a.txt').error).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(card('a.txt')).toMatchObject({ error: 'No progress for 15 seconds', retryable: true, upload: null });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(xhrs()).toHaveLength(2);
  });

  it('waits for the server after a lost connection, then sends again', async () => {
    const health = stubHealth(false, false, true);
    add('a.txt');
    xhrs()[0]!.fail();
    await tick();
    expect(card('a.txt').upload).toEqual({ phase: 'reconnecting', percent: null });
    await vi.advanceTimersByTimeAsync(4_000);
    expect(health).toHaveBeenCalledTimes(2);
    expect(xhrs()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(xhrs()).toHaveLength(2);
    xhrs()[1]!.respond(200, '{"path":"/tmp/a.txt"}');
    await tick();
    expect(card('a.txt').serverPath).toBe('/tmp/a.txt');
  });

  it('waits for the server when an upload stalls in degraded mode', async () => {
    stubHealth(true);
    useConnectionState.setState({ serverReachable: false });
    add('a.txt');
    await vi.advanceTimersByTimeAsync(15_000);
    expect(card('a.txt').upload?.phase).toBe('reconnecting');
    expect(xhrs()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(xhrs()).toHaveLength(2);
  });

  it('gives up after 60 s when the server stays away', async () => {
    stubHealth(false);
    add('a.txt');
    xhrs()[0]!.fail();
    await vi.advanceTimersByTimeAsync(59_000);
    expect(card('a.txt').error).toBeNull();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(card('a.txt')).toMatchObject({ error: 'The connection to Overdeck was lost', retryable: true });
    expect(xhrs()).toHaveLength(1);
  });

  it('sends nothing more when the card is removed during the wait', async () => {
    const health = stubHealth(true);
    add('a.txt');
    xhrs()[0]!.fail();
    await tick();
    useComposerStore.getState().removeAttachment(CONV, card('a.txt').id);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(health).not.toHaveBeenCalled();
    expect(xhrs()).toHaveLength(1);
  });

  it.each([[500, 1], [429, 1], [502, 2], [503, 2], [504, 2]])('after a %i answer makes %i request(s)', async (status, requests) => {
    stubHealth(true);
    add('a.txt');
    xhrs()[0]!.respond(status, '');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(xhrs()).toHaveLength(requests);
  });
});

describe('retryAttachment', () => {
  const retry = () => useComposerStore.getState().retryAttachment(CONV, card('a.txt').id);

  it('uploads the same file again, with a new automatic retry', async () => {
    add('a.txt');
    xhrs()[0]!.respond(500, '');
    await tick();
    retry();
    expect(card('a.txt')).toMatchObject({ error: null, upload: { phase: 'uploading', percent: null } });
    expect(xhrs()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(xhrs()).toHaveLength(3);
    xhrs()[2]!.respond(200, '{"path":"/tmp/a.txt"}');
    await tick();
    expect(card('a.txt').serverPath).toBe('/tmp/a.txt');
  });

  it('does nothing for a refused file or a running upload', async () => {
    add('a.txt');
    retry();
    expect(xhrs()).toHaveLength(1);
    xhrs()[0]!.respond(400, '{"error":"Unsupported file"}');
    await tick();
    retry();
    expect(xhrs()).toHaveLength(1);
    expect(card('a.txt').error).toBe('Unsupported file');
  });
});

describe('the size limit', () => {
  function addOfSize(size: number): void {
    const file = new File(['x'], 'big.txt', { type: 'text/plain' });
    Object.defineProperty(file, 'size', { value: size });
    useComposerStore.getState().enqueueAttachments(CONV, [file]);
  }

  it('refuses a file one byte over without a request', async () => {
    addOfSize(MAX_ATTACHMENT_BYTES + 1);
    await tick();
    expect(xhrs()).toHaveLength(0);
    expect(card('big.txt')).toMatchObject({ error: 'Larger than the 5 MB limit', retryable: false, upload: null });
  });

  it('uploads a file of exactly the limit', () => {
    addOfSize(MAX_ATTACHMENT_BYTES);
    expect(xhrs()).toHaveLength(1);
  });
});
