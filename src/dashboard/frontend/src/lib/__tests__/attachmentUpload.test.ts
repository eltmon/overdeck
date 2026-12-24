import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UPLOAD_START_MS, UploadError, uploadAttachmentOnce } from '../attachmentUpload';
import { pausePolls } from '../pollPause';
import { installRequestFailureObserver, reportRequestFailure } from '../requestFailures';
import { FakeUploadXhr } from '../../test-utils/fakeUploadXhr';

vi.mock('../requestFailures', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../requestFailures')>();
  return { ...actual, reportRequestFailure: vi.fn(actual.reportRequestFailure) };
});

const resumePolls = vi.fn();
vi.mock('../pollPause', () => ({ pausePolls: vi.fn(() => resumePolls) }));

const file = new File(['png-bytes'], 'shot.png', { type: 'image/png' });

/** Starts one attempt and records how it settles, so a pending attempt can be observed too. */
function start(signal: AbortSignal = new AbortController().signal) {
  const onProgress = vi.fn();
  const state: { path?: string; error?: UploadError } = {};
  void uploadAttachmentOnce('conv', file, 'image', { signal, onProgress }).then(
    (path) => { state.path = path; },
    (error: UploadError) => { state.error = error; },
  );
  return { state, onProgress, xhr: FakeUploadXhr.instances.at(-1)! };
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeUploadXhr.instances = [];
  vi.mocked(reportRequestFailure).mockClear();
  vi.mocked(pausePolls).mockClear();
  resumePolls.mockClear();
  vi.stubGlobal('XMLHttpRequest', FakeUploadXhr);
});

afterEach(() => {
  delete (globalThis as { __OVERDECK_NATIVE__?: boolean }).__OVERDECK_NATIVE__;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('uploadAttachmentOnce in the browser', () => {
  it('posts the file and returns the stored path', async () => {
    const { state, xhr } = start();
    expect(xhr.method).toBe('POST');
    expect(xhr.url).toBe('/api/conversations/conv/upload-image');
    expect(xhr.body?.get('filename')).toBe('shot.png');
    expect(xhr.body?.get('mimeType')).toBe('image/png');
    xhr.respond(200, JSON.stringify({ path: '/tmp/shot.png' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(state.path).toBe('/tmp/shot.png');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('makes the polls step aside only while no bytes move (PAN-7164)', async () => {
    const moving = start();
    moving.xhr.progress(10, 100);
    await vi.advanceTimersByTimeAsync(UPLOAD_START_MS);
    expect(pausePolls).not.toHaveBeenCalled();

    const waiting = start();
    await vi.advanceTimersByTimeAsync(UPLOAD_START_MS);
    expect(pausePolls).toHaveBeenCalledTimes(1);
    expect(resumePolls).not.toHaveBeenCalled();
    waiting.xhr.progress(10, 100);
    expect(resumePolls).toHaveBeenCalled();

    const failing = start();
    await vi.advanceTimersByTimeAsync(UPLOAD_START_MS);
    resumePolls.mockClear();
    failing.xhr.fail();
    await vi.advanceTimersByTimeAsync(0);
    expect(resumePolls).toHaveBeenCalled();
  });

  it('stalls at 15,000 ms without progress, not at 14,999 ms, and aborts the request', async () => {
    const { state, xhr } = start();
    await vi.advanceTimersByTimeAsync(14_999);
    expect(state.error).toBeUndefined();
    expect(xhr.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(state.error).toBeInstanceOf(UploadError);
    expect(state.error?.kind).toBe('stalled');
    expect(xhr.aborted).toBe(true);
  });

  it('stays open while bytes move and stalls 15 s after the last new byte', async () => {
    const { state, onProgress, xhr } = start();
    await vi.advanceTimersByTimeAsync(14_000);
    xhr.progress(100, 1000);
    await vi.advanceTimersByTimeAsync(14_000);
    xhr.progress(425, 1000);
    expect(onProgress.mock.calls).toEqual([[10], [42]]);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(state.error).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(state.error?.kind).toBe('stalled');
  });

  it('does not extend the time for a repeated byte count', async () => {
    const { state, onProgress, xhr } = start();
    xhr.progress(100, 1000);
    await vi.advanceTimersByTimeAsync(10_000);
    xhr.progress(100, 1000);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(state.error?.kind).toBe('stalled');
    expect(onProgress).toHaveBeenCalledTimes(1);
  });

  it('stalls when every byte is sent and no answer comes', async () => {
    const { state, onProgress, xhr } = start();
    xhr.progress(1000, 1000);
    expect(onProgress).toHaveBeenLastCalledWith(100);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(state.error?.kind).toBe('stalled');
  });

  it('rejects as cancelled and aborts the request when the caller aborts', async () => {
    const controller = new AbortController();
    const { state, xhr } = start(controller.signal);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(state.error?.kind).toBe('cancelled');
    expect(xhr.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('sends nothing when the caller has already aborted', async () => {
    const { state } = start(AbortSignal.abort());
    await vi.advanceTimersByTimeAsync(0);
    expect(state.error?.kind).toBe('cancelled');
    expect(FakeUploadXhr.instances).toHaveLength(0);
  });

  it("gives the server's error text and status", async () => {
    const { state, xhr } = start();
    xhr.respond(400, JSON.stringify({ error: 'File content does not match declared MIME type' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(state.error).toMatchObject({
      kind: 'http', status: 400, message: 'File content does not match declared MIME type',
    });
  });

  it('names the status when the error body is empty', async () => {
    const { state, xhr } = start();
    xhr.respond(500, '');
    await vi.advanceTimersByTimeAsync(0);
    expect(state.error).toMatchObject({ kind: 'http', status: 500, message: 'The server answered 500' });
  });

  it.each(['<html>', '{}', '{"path":""}'])('rejects the unreadable answer %s', async (text) => {
    const { state, xhr } = start();
    xhr.respond(200, text);
    await vi.advanceTimersByTimeAsync(0);
    expect(state.error?.kind).toBe('response');
  });

  it('reports a lost connection', async () => {
    const { state, xhr } = start();
    xhr.fail();
    await vi.advanceTimersByTimeAsync(0);
    expect(state.error?.kind).toBe('connection');
  });
});

describe('uploadAttachmentOnce in the phone app', () => {
  beforeEach(() => {
    (globalThis as { __OVERDECK_NATIVE__?: boolean }).__OVERDECK_NATIVE__ = true;
  });

  it('uses fetch with onUploadProgress and creates no XMLHttpRequest', async () => {
    const fetchMock = vi.fn(async (_url: string, init: { onUploadProgress: (sent: number, total: number) => void }) => {
      init.onUploadProgress(420, 1000);
      return Response.json({ path: '/tmp/phone.png' });
    });
    vi.stubGlobal('fetch', fetchMock);
    const { state, onProgress } = start();
    await vi.advanceTimersByTimeAsync(0);
    expect(state.path).toBe('/tmp/phone.png');
    expect(onProgress).toHaveBeenCalledWith(42);
    expect(fetchMock).toHaveBeenCalledWith('/api/conversations/conv/upload-image', expect.objectContaining({
      method: 'POST', onUploadProgress: expect.any(Function), signal: expect.any(AbortSignal),
    }));
    expect(FakeUploadXhr.instances).toHaveLength(0);
  });

  it('stalls at 15 s even when fetch ignores its signal', async () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => {})));
    const { state } = start();
    await vi.advanceTimersByTimeAsync(14_999);
    expect(state.error).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(state.error?.kind).toBe('stalled');
    expect(reportRequestFailure).not.toHaveBeenCalled();
  });
});

describe('telemetry for browser uploads', () => {
  const report = vi.fn();
  let uninstall: () => void;

  beforeEach(() => {
    report.mockClear();
    const target = { fetch: vi.fn() as unknown as typeof fetch, location: { host: 'overdeck.localhost' } };
    uninstall = installRequestFailureObserver({ client: 'desktop', target, report });
  });

  afterEach(() => uninstall());

  it('reports a stall once, as a timeout', async () => {
    start();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ method: 'POST', status: 'timeout' }));
  });

  it.each([
    ['network', (xhr: FakeUploadXhr) => xhr.fail()],
    ['500', (xhr: FakeUploadXhr) => xhr.respond(500, '')],
  ])('reports %s', async (status, end) => {
    end(start().xhr);
    await vi.advanceTimersByTimeAsync(0);
    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ status }));
  });

  it("reports nothing for a user's own cancel", async () => {
    const controller = new AbortController();
    const { state } = start(controller.signal);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(state.error?.kind).toBe('cancelled');
    expect(report).not.toHaveBeenCalled();
  });
});
