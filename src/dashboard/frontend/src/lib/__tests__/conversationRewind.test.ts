/**
 * PAN-5852 Edit from here — the client library: composer restore, attachment fetch,
 * the 120 s POST timeout, and the in-memory rewinding flag.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const toastError = vi.hoisted(() => vi.fn());
vi.mock('sonner', () => ({ toast: { error: (message: string) => toastError(message) } }));

import { registerComposerRestoreTarget, resetComposerStore, useComposerStore } from '../composerStore';
import {
  applyRewindToComposer,
  fetchAttachmentFiles,
  postRewind,
  REWIND_POST_TIMEOUT_MS,
  RewindRequestError,
  RewindTimeoutError,
  useConversationRewindStore,
} from '../conversationRewind';

const CONV = 'rewind-conv';

beforeEach(() => {
  resetComposerStore();
  toastError.mockClear();
  localStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetComposerStore();
});

describe('applyRewindToComposer', () => {
  it('appends to the draft with a blank line, enqueues the files and focuses the end', () => {
    let text = 'draft';
    const focusEnd = vi.fn();
    const unregister = registerComposerRestoreTarget(CONV, {
      isEmpty: () => text === '',
      setText: (next) => { text = next; },
      getText: () => text,
      focusEnd,
    });
    const enqueue = vi.spyOn(useComposerStore.getState(), 'enqueueAttachments').mockReturnValue({ rejected: [] });
    const files = [new File(['x'], 'a.txt', { type: 'text/plain' })];

    applyRewindToComposer(CONV, 'hello', files);

    expect(text).toBe('draft\n\nhello');
    expect(enqueue).toHaveBeenCalledWith(CONV, files);
    expect(focusEnd).toHaveBeenCalledTimes(1);
    unregister();
  });

  it('uses the prompt alone when the composer is empty', () => {
    let text = '';
    const unregister = registerComposerRestoreTarget(CONV, {
      isEmpty: () => true, setText: (next) => { text = next; }, getText: () => text, focusEnd: () => {},
    });
    applyRewindToComposer(CONV, 'hello', []);
    expect(text).toBe('hello');
    unregister();
  });

  it('writes the saved draft when no composer is mounted', () => {
    applyRewindToComposer(CONV, 'hello', []);
    applyRewindToComposer(CONV, 'again', []);
    const saved = Object.keys(localStorage).map((key) => localStorage.getItem(key) ?? '');
    expect(saved.some((value) => value.includes('hello\n\nagain'))).toBe(true);
  });
});

describe('fetchAttachmentFiles', () => {
  it('skips an attachment that fails to fetch, names it in a toast, and returns the rest', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => (url.endsWith('bad.pdf')
      ? new Response('missing', { status: 404 })
      : new Response(new Blob(['data'], { type: 'text/plain' })))));
    const files = await fetchAttachmentFiles([
      { fileName: 'good.txt', url: '/api/conversations/c/attachments/good.txt' },
      { fileName: 'bad.pdf', url: '/api/conversations/c/attachments/bad.pdf' },
    ]);
    expect(files.map((file) => file.name)).toEqual(['good.txt']);
    expect(toastError).toHaveBeenCalledTimes(1);
    expect(toastError.mock.calls[0]![0]).toContain('bad.pdf');
  });
});

describe('postRewind', () => {
  const body = { messageId: 'u2', expectedLastRowId: 'a2', restoreFiles: false };

  it('aborts after 120 s and rejects with a timeout error', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
    })));
    const pending = postRewind(CONV, body);
    const outcome = expect(pending).rejects.toBeInstanceOf(RewindTimeoutError);
    await vi.advanceTimersByTimeAsync(REWIND_POST_TIMEOUT_MS - 1);
    expect(useConversationRewindStore.getState().rewinding[CONV]).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    await outcome;
    expect(useConversationRewindStore.getState().rewinding[CONV]).toBeUndefined();
  });

  it('marks the conversation as rewinding only while the POST is in flight, and never persists it', async () => {
    let resolveFetch: (response: Response) => void = () => {};
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { resolveFetch = resolve; })));
    const pending = postRewind(CONV, body);
    expect(useConversationRewindStore.getState().rewinding[CONV]).toBe(true);
    resolveFetch(new Response(JSON.stringify({ filesRestored: false }), { status: 200 }));
    await expect(pending).resolves.toEqual({ filesRestored: false });
    expect(useConversationRewindStore.getState().rewinding[CONV]).toBeUndefined();
    expect(Object.keys(localStorage).filter((key) => key.toLowerCase().includes('rewind'))).toEqual([]);
  });

  it('rejects a refusal with its status, code and message', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'The conversation has changed.', code: 'stale' }), { status: 409 })));
    const error = await postRewind(CONV, body).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RewindRequestError);
    expect(error).toMatchObject({ status: 409, code: 'stale', message: 'The conversation has changed.' });
  });
});
