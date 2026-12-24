import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getConversationAttachments, resetComposerStore, useComposerStore } from '../composerStore';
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
