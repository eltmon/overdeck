import { EventEmitter } from 'node:events';

import type { BrowserStreamInput } from '@overdeck/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  RECORDING_KEY_CHECK_MS,
  beginRecording,
  discardRecording,
  drainRecording,
  finishRecording,
  recordViewerInput,
  recordingKeyLabel,
  recordingOf,
  type BeginRecordingOptions,
} from '../captures/tab-recording.js';

// PAN-6052 (P16) WI-A5: the shared recording core. The encoder page, the recording's CDP session and the
// part file are fakes; encoder calls are told apart by the recorder method their source calls.

const NOW = Date.parse('2026-12-06T10:15:00Z');
const b64 = (text: string) => Buffer.from(text).toString('base64');

afterEach(() => {
  vi.useRealTimers();
});

function fakeEncoder(options: { drains?: string[][]; stopHangs?: boolean; tooLarge?: boolean } = {}) {
  const drains = [...(options.drains ?? [])];
  const scripts: string[] = [];
  const calls: Array<{ method: string; arg: unknown }> = [];
  const evaluate = vi.fn(async (script: unknown, arg?: unknown) => {
    if (typeof script === 'string') {
      scripts.push(script);
      return undefined;
    }
    const source = String(script);
    const method = ['frame', 'cursor', 'ring', 'key', 'drain', 'stop'].find((name) => source.includes(`.${name}(`)) ?? 'unknown';
    calls.push({ method, arg });
    if (method === 'frame') return true;
    if (method === 'drain') {
      const batch = drains.shift() ?? [];
      const max = arg as number;
      // The encoder hands over at most `max` chunks per call and says whether more wait.
      if (batch.length > max) drains.unshift(batch.slice(max))
      return { chunks: batch.slice(0, max), mimeType: 'video/webm;codecs=vp9', tooLarge: options.tooLarge ?? false, more: batch.length > max };
    }
    if (method === 'stop') {
      if (options.stopHangs) return new Promise(() => undefined);
      return { mimeType: 'video/webm;codecs=vp9', tooLarge: false };
    }
    return undefined;
  });
  return { evaluate, close: vi.fn(async () => undefined), scripts, calls, of: (method: string) => calls.filter((call) => call.method === method) };
}

/** `sensitive` answers the chrome-world check; a function lets a test hold it pending. */
function harness(options: { encoder?: ReturnType<typeof fakeEncoder>; sensitive?: boolean | (() => Promise<unknown>) } = {}) {
  const encoder = options.encoder ?? fakeEncoder();
  const session = Object.assign(new EventEmitter(), {
    send: vi.fn(async (_method: string, _params?: unknown) => ({})),
    detach: vi.fn(async () => undefined),
  });
  const context = { newPage: vi.fn(async () => encoder), newCDPSession: vi.fn(async () => session) };
  const sensitive = options.sensitive ?? false;
  const cdp = {
    send: vi.fn(async (method: string, params?: { contextId?: number }) => {
      if (method === 'Page.captureScreenshot') return { data: b64('jpeg') };
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 7 };
      if (method === 'Runtime.evaluate' && params?.contextId === 7) {
        return typeof sensitive === 'function' ? sensitive() : { result: { value: sensitive } };
      }
      return { result: {} };
    }),
  };
  const tab = {
    page: { context: () => context, viewportSize: () => ({ width: 1280, height: 800 }) },
    cdp,
    closing: false,
    dialog: null,
  } as unknown as Parameters<typeof beginRecording>[0] & Parameters<typeof finishRecording>[0];
  const part: Buffer[] = [];
  const append = vi.fn(async (_path: string, data: Uint8Array) => void part.push(Buffer.from(data)));
  const options_: BeginRecordingOptions = {
    by: 'user',
    owner: 'operator',
    frameRate: 30,
    showInput: true,
    keyStyle: 'mac',
    partPath: '/captures/.recording-x.part',
    maxBytes: 1_000,
    now: NOW,
    append,
  };
  return { tab, encoder, session, context, cdp, append, part: () => Buffer.concat(part).toString(), begin: (extra: Partial<BeginRecordingOptions> = {}) => beginRecording(tab, { ...options_, ...extra }) };
}

const mouse = (action: 'down' | 'up' | 'move', x = 10, y = 20): BrowserStreamInput => ({
  type: 'mouse',
  action,
  x,
  y,
  button: action === 'move' ? 'none' : 'left',
  buttons: action === 'down' ? 1 : 0,
  clickCount: action === 'move' ? 0 : 1,
  modifiers: 0,
});
const key = (k: string, modifiers = 0): BrowserStreamInput => ({ type: 'key', action: 'down', key: k, code: `Key${k.toUpperCase()}`, modifiers });

describe('beginRecording', () => {
  it('opens an encoder page and starts a quality 90 screencast on a new CDP session', async () => {
    const h = harness();
    await expect(h.begin({ frameRate: 60 })).resolves.toEqual({ startedAt: new Date(NOW).toISOString() });
    expect(h.context.newPage).toHaveBeenCalledTimes(1);
    expect(h.context.newCDPSession).toHaveBeenCalledWith(h.tab.page);
    expect(h.encoder.scripts[0]).toContain('window.__overdeckRecorder');
    expect(h.encoder.scripts[0]).toContain('captureStream(60)');
    expect(h.encoder.of('frame')).toHaveLength(1);
    expect(h.session.send).toHaveBeenCalledWith('Page.startScreencast', { format: 'jpeg', quality: 90, everyNthFrame: 1 });
    expect(recordingOf(h.tab)).toMatchObject({ by: 'user', owner: 'operator', frameRate: 60, showInput: true, bytes: 0 });
  });

  it('refuses a second recording on the tab, also while the first is starting', async () => {
    const h = harness();
    const first = h.begin();
    await expect(h.begin()).rejects.toMatchObject({ code: 'recording_active' });
    await first;
    await expect(h.begin({ by: 'agent', owner: 'agent-1' })).rejects.toMatchObject({ code: 'recording_active' });
    expect(h.context.newPage).toHaveBeenCalledTimes(1);
  });
});

describe('drainRecording', () => {
  it('appends drained chunks to the part file in order', async () => {
    const h = harness({ encoder: fakeEncoder({ drains: [[b64('ab'), b64('cd')], [b64('ef')]] }) });
    await h.begin();
    await expect(drainRecording(h.tab)).resolves.toEqual({ bytes: 4, truncated: false });
    await expect(drainRecording(h.tab)).resolves.toEqual({ bytes: 6, truncated: false });
    expect(h.part()).toBe('abcdef');
    expect(drainRecording({})).toBeNull();
  });

  it('stops at maxBytes with truncated and appends nothing more', async () => {
    const h = harness({ encoder: fakeEncoder({ drains: [[b64('1234')], [b64('5678'), b64('9')], [b64('0')]] }) });
    await h.begin({ maxBytes: 6 });
    await drainRecording(h.tab);
    await expect(drainRecording(h.tab)).resolves.toEqual({ bytes: 4, truncated: true });
    expect(h.session.send).toHaveBeenCalledWith('Page.stopScreencast');
    await expect(drainRecording(h.tab)).resolves.toEqual({ bytes: 4, truncated: true });
    expect(h.part()).toBe('1234');
  });

  it('drains a long backlog in batches of 8 chunks', async () => {
    const backlog = Array.from({ length: 20 }, (_, index) => b64(String.fromCharCode(97 + index)))
    const h = harness({ encoder: fakeEncoder({ drains: [backlog] }) });
    await h.begin();
    await expect(drainRecording(h.tab)).resolves.toEqual({ bytes: 20, truncated: false });
    expect(h.encoder.of('drain').map((call) => call.arg)).toEqual([8, 8, 8]);
    expect(h.part()).toBe('abcdefghijklmnopqrst');
  });

  it('reports truncated when the encoder hit its own limit', async () => {
    const h = harness({ encoder: fakeEncoder({ drains: [[b64('ab')]], tooLarge: true }) });
    await h.begin();
    await expect(drainRecording(h.tab)).resolves.toEqual({ bytes: 2, truncated: true });
  });
});

describe('finishRecording and discardRecording', () => {
  it('stops the encoder, drains the rest and returns the part file', async () => {
    const h = harness({ encoder: fakeEncoder({ drains: [[b64('ab')], [b64('cd')]] }) });
    await h.begin();
    await drainRecording(h.tab);
    const finished = await finishRecording(h.tab, { deadlineMs: 30_000 });
    expect(finished).toEqual({
      by: 'user',
      owner: 'operator',
      startedAt: new Date(NOW).toISOString(),
      partPath: '/captures/.recording-x.part',
      bytes: 4,
      truncated: false,
      mimeType: 'video/webm',
      extension: 'webm',
    });
    expect(h.part()).toBe('abcd');
    expect(h.encoder.of('stop')).toHaveLength(1);
    expect(h.encoder.close).toHaveBeenCalled();
    expect(h.session.detach).toHaveBeenCalled();
    expect(recordingOf(h.tab)).toBeNull();
    await expect(finishRecording(h.tab, { deadlineMs: 30_000 })).rejects.toMatchObject({ code: 'recording_not_active' });
  });

  it('refuses a recording that captured nothing', async () => {
    const h = harness();
    await h.begin();
    await expect(finishRecording(h.tab, { deadlineMs: 30_000 })).rejects.toMatchObject({ code: 'recording_failed', message: 'The recording failed: the recording captured no frames.' });
  });

  it('saves the drained prefix as truncated when the stop passes the deadline', async () => {
    const h = harness({ encoder: fakeEncoder({ drains: [[b64('ab')]], stopHangs: true }) });
    await h.begin();
    await drainRecording(h.tab);
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const finishing = finishRecording(h.tab, { deadlineMs: 30_000 });
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(finishing).resolves.toMatchObject({ bytes: 2, truncated: true });
    expect(h.encoder.close).toHaveBeenCalled();
  });

  it('discards without a file', async () => {
    const h = harness();
    await h.begin();
    await discardRecording(h.tab);
    expect(h.encoder.close).toHaveBeenCalled();
    expect(recordingOf(h.tab)).toBeNull();
  });
});

describe('recordViewerInput', () => {
  it('does nothing when the tab records nothing', () => {
    const h = harness();
    expect(recordViewerInput(h.tab, mouse('down'))).toBeUndefined();
    expect(h.encoder.calls).toEqual([]);
  });

  it('with showInput off draws only the cursor', async () => {
    const h = harness();
    await h.begin({ showInput: false });
    recordViewerInput(h.tab, mouse('down', 30, 40));
    recordViewerInput(h.tab, key('k'));
    await vi.waitFor(() => expect(h.encoder.of('cursor')).toHaveLength(1));
    await new Promise((resolve) => setImmediate(resolve));
    expect(h.encoder.of('cursor')[0]?.arg).toEqual([30, 40, 'down']);
    expect(h.encoder.of('ring')).toEqual([]);
    expect(h.encoder.of('key')).toEqual([]);
    expect(h.cdp.send).not.toHaveBeenCalledWith('Runtime.evaluate', expect.objectContaining({ contextId: 7 }));
  });

  it('with showInput on draws the press ring on a left down and up', async () => {
    const h = harness();
    await h.begin();
    recordViewerInput(h.tab, mouse('down'));
    recordViewerInput(h.tab, mouse('move'));
    recordViewerInput(h.tab, mouse('up'));
    await vi.waitFor(() => expect(h.encoder.of('ring').map((call) => call.arg)).toEqual([[10, 20, 'down'], [10, 20, 'up']]));
    expect(h.encoder.of('cursor')).toHaveLength(3);
  });

  it('sends no key label in sensitive focus', async () => {
    const h = harness({ sensitive: true });
    await h.begin();
    recordViewerInput(h.tab, key('k'));
    await vi.waitFor(() => expect(h.cdp.send).toHaveBeenCalledWith('Runtime.evaluate', expect.objectContaining({ contextId: 7 })));
    await new Promise((resolve) => setImmediate(resolve));
    expect(h.encoder.of('key')).toEqual([]);
  });

  it('sends no key label when the check fails', async () => {
    const h = harness({ sensitive: () => Promise.reject(new Error('target closed')) });
    await h.begin();
    recordViewerInput(h.tab, key('k'));
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    expect(h.encoder.of('key')).toEqual([]);
  });

  it('sends no key label when the check times out at 250 ms', async () => {
    let answer: (value: unknown) => void = () => undefined;
    const h = harness({ sensitive: () => new Promise((resolve) => (answer = resolve)) });
    await h.begin();
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    recordViewerInput(h.tab, key('k'));
    await vi.advanceTimersByTimeAsync(RECORDING_KEY_CHECK_MS);
    answer({ result: { value: false } });
    await vi.advanceTimersByTimeAsync(10);
    expect(h.encoder.of('key')).toEqual([]);
  });

  it('returns before the check answers and draws the label only after it answers false', async () => {
    let answer: (value: unknown) => void = () => undefined;
    const h = harness({ sensitive: () => new Promise((resolve) => (answer = resolve)) });
    await h.begin({ keyStyle: 'pc' });
    expect(recordViewerInput(h.tab, key('k', 2 | 8))).toBeUndefined();
    await vi.waitFor(() => expect(h.cdp.send).toHaveBeenCalledWith('Runtime.evaluate', expect.objectContaining({ contextId: 7 })));
    expect(h.encoder.of('key')).toEqual([]);
    answer({ result: { value: false } });
    await vi.waitFor(() => expect(h.encoder.of('key').map((call) => call.arg)).toEqual(['Ctrl + Shift + K']));
  });
});

describe('recordingKeyLabel', () => {
  const press = (k: string, extra: Partial<{ metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }>) => ({
    key: k,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    ...extra,
  });

  it('uses the macOS glyphs with ⌘ first and the PC names joined with +', () => {
    expect(recordingKeyLabel(press('k', { shiftKey: true, metaKey: true }), true)).toBe('⌘⇧K');
    expect(recordingKeyLabel(press('k', { shiftKey: true, ctrlKey: true, altKey: true }), true)).toBe('⌃⌥⇧K');
    expect(recordingKeyLabel(press('k', { metaKey: true, ctrlKey: true }), false)).toBe('Ctrl + Win + K');
    expect(recordingKeyLabel(press('k', { shiftKey: true, ctrlKey: true }), false)).toBe('Ctrl + Shift + K');
    expect(recordingKeyLabel(press('Enter', {}), true)).toBe('↵');
    expect(recordingKeyLabel(press(' ', {}), false)).toBe('Space');
    expect(recordingKeyLabel(press('Shift', { shiftKey: true }), false)).toBe('Shift');
    expect(recordingKeyLabel(press('Dead', {}), true)).toBeNull();
  });
});
