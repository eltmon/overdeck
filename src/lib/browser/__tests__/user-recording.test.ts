import { EventEmitter } from 'node:events';

import { BROWSER_USER_RECORDING_MAX_MS, type BrowserCapture } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { recordingOf } from '../captures/tab-recording.js';
import {
  RECORDING_DRAIN_MS,
  activeUserRecordingTab,
  feature,
  startUserRecording,
  stopUserRecording,
  type UserRecordingDeps,
} from '../captures/user-recording.js';
import type { ServerTab, ViewerHandle } from '../host-types.js';

// PAN-6052 (P16) WI-A6: user recordings on the shared core (D-5 to D-8a). The encoder page, the CDP sessions and the
// captures folder are fakes (no real fs under fake timers).

const NOW = Date.parse('2026-12-06T10:15:00Z');
const b64 = (text: string) => Buffer.from(text).toString('base64');

function fakeEncoder() {
  const calls: string[] = [];
  const evaluate = vi.fn(async (script: unknown) => {
    if (typeof script === 'string') return undefined;
    const source = String(script);
    const method = ['frame', 'cursor', 'ring', 'key', 'drain', 'stop'].find((name) => source.includes(`.${name}(`)) ?? 'unknown';
    calls.push(method);
    if (method === 'frame') return true;
    if (method === 'drain') return { chunks: [b64('chunk')], mimeType: 'video/webm;codecs=vp9', tooLarge: false };
    if (method === 'stop') return { mimeType: 'video/webm;codecs=vp9', tooLarge: false };
    return undefined;
  });
  return { evaluate, close: vi.fn(async () => undefined), calls };
}

function fakeTab(tabId: string, url = 'https://example.com/a') {
  const encoder = fakeEncoder();
  const session = Object.assign(new EventEmitter(), { send: vi.fn(async () => ({})), detach: vi.fn(async () => undefined) });
  const context = { newPage: vi.fn(async () => encoder), newCDPSession: vi.fn(async () => session) };
  const page = Object.assign(new EventEmitter(), {
    context: () => context,
    viewportSize: () => ({ width: 1280, height: 800 }),
    url: () => url,
    title: async () => `Title ${tabId}`,
    isClosed: () => false,
  });
  const pushed: unknown[] = [];
  const viewer = { id: 'v1', push: (output: unknown) => pushed.push(output) } as unknown as ViewerHandle;
  const cdp = { send: vi.fn(async (method: string) => (method === 'Page.captureScreenshot' ? { data: b64('jpeg') } : { result: {} })) };
  const tab = {
    tabId,
    page,
    cdp,
    closing: false,
    dialog: null,
    crash: undefined,
    viewerSet: new Set([viewer]),
    control: { controller: 'v1' },
  } as unknown as ServerTab;
  return { tab, page, encoder, session, pushed, viewer };
}

const released: string[] = [];
const committed: Array<{ partPath: string; name: string; extra: unknown }> = [];

const deps = (): UserRecordingDeps => ({
  home: '/home/ada/.overdeck',
  now: () => NOW,
  settings: () => ({ frameRate: 30, showInput: true, retentionDays: 30 }),
  protect: async (tabId) => () => void released.push(tabId),
  append: async () => undefined,
  store: {
    prune: vi.fn(async () => ({ removed: 0 })),
    newPart: async () => '/home/ada/.overdeck/browser/captures/.recording-x.part',
    commit: async (_home, partPath, name, extra) => {
      committed.push({ partPath, name, extra });
      return { name, kind: 'recording', path: `/captures/${name}`, mimeType: 'video/webm', sizeBytes: 10, createdAt: '', pageUrl: null } as BrowserCapture;
    },
  },
});

beforeEach(() => {
  released.length = 0;
  committed.length = 0;
  vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval'] });
});

afterEach(async () => {
  const tab = activeUserRecordingTab();
  if (tab) await stopUserRecording(tab).catch(() => undefined);
  vi.useRealTimers();
});

const recordingStates = (pushed: unknown[]) => pushed.filter((output) => (output as { type: string }).type === 'recordingState');

describe('user recordings', () => {
  it('drains every 2 s and saves the part file under a capture name on stop', async () => {
    const t = fakeTab('tab-1');
    const started = await startUserRecording(t.tab, { keyStyle: 'mac' }, deps());
    expect(started).toEqual({
      startedAt: new Date(NOW).toISOString(),
      endsAt: new Date(NOW + BROWSER_USER_RECORDING_MAX_MS).toISOString(),
      frameRate: 30,
      showInput: true,
    });
    expect(recordingOf(t.tab)).toMatchObject({ by: 'user', owner: 'operator' });
    expect(t.encoder.calls.filter((call) => call === 'drain')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(RECORDING_DRAIN_MS);
    expect(t.encoder.calls.filter((call) => call === 'drain')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(RECORDING_DRAIN_MS);
    expect(t.encoder.calls.filter((call) => call === 'drain')).toHaveLength(2);

    const stopped = await stopUserRecording(t.tab);
    expect(committed).toHaveLength(1);
    expect(committed[0]?.partPath).toBe('/home/ada/.overdeck/browser/captures/.recording-x.part');
    expect(committed[0]?.name).toMatch(/^browser-recording-example-com-20261206T101500Z-[0-9a-f]{8}\.webm$/);
    expect(committed[0]?.extra).toEqual({ pageUrl: 'https://example.com/a', truncated: false });
    expect(stopped).toMatchObject({ truncated: false, capture: { kind: 'recording' } });
    expect(recordingStates(t.pushed).at(-1)).toEqual({ type: 'recordingState', recording: null, ended: null });
    await expect(stopUserRecording(t.tab)).rejects.toMatchObject({ code: 'recording_not_active' });
  });

  it('refuses a second user recording elsewhere and a second start on the same tab', async () => {
    const a = fakeTab('tab-a');
    const b = fakeTab('tab-b');
    await startUserRecording(a.tab, { keyStyle: 'pc' }, deps());
    await expect(startUserRecording(b.tab, { keyStyle: 'pc' }, deps())).rejects.toMatchObject({
      code: 'recording_busy',
      message: 'Another tab is being recorded: Title tab-a. Stop that recording first.',
    });
    await expect(startUserRecording(a.tab, { keyStyle: 'pc' }, deps())).rejects.toMatchObject({ code: 'recording_active' });
    expect(b.encoder.calls).toEqual([]);
  });

  it('saves at 30 minutes and tells viewers the reason', async () => {
    const t = fakeTab('tab-1');
    await startUserRecording(t.tab, { keyStyle: 'mac' }, deps());
    await vi.advanceTimersByTimeAsync(BROWSER_USER_RECORDING_MAX_MS);
    await vi.waitFor(() => expect(committed).toHaveLength(1));
    expect(recordingStates(t.pushed).at(-1)).toMatchObject({
      recording: null,
      ended: { reason: 'duration_limit', capture: { kind: 'recording' }, message: 'The recording reached 30 minutes and was saved.' },
    });
    expect(activeUserRecordingTab()).toBeNull();
  });

  it('saves with tab_closed when the page closes, and page_replaced after a crash', async () => {
    const t = fakeTab('tab-1');
    await startUserRecording(t.tab, { keyStyle: 'mac' }, deps());
    await vi.advanceTimersByTimeAsync(RECORDING_DRAIN_MS);
    (t.tab as { closing: boolean }).closing = true;
    t.page.emit('close');
    await vi.waitFor(() => expect(committed).toHaveLength(1));
    expect(released).toEqual(['tab-1']);

    const crashed = fakeTab('tab-2');
    await startUserRecording(crashed.tab, { keyStyle: 'mac' }, deps());
    await vi.advanceTimersByTimeAsync(RECORDING_DRAIN_MS);
    (crashed.tab as { crash: unknown }).crash = { code: -1, description: 'crashed' };
    crashed.page.emit('close');
    await vi.waitFor(() => expect(committed).toHaveLength(2));
    expect(recordingStates(crashed.pushed).at(-1)).toMatchObject({ ended: { reason: 'page_replaced' } });
  });

  it('takes the Memory Saver protection at start and releases it at stop', async () => {
    const t = fakeTab('tab-1');
    await startUserRecording(t.tab, { keyStyle: 'mac' }, deps());
    expect(released).toEqual([]);
    await vi.advanceTimersByTimeAsync(RECORDING_DRAIN_MS);
    await stopUserRecording(t.tab);
    expect(released).toEqual(['tab-1']);
  });

  it('tells a viewer that attaches mid-recording', async () => {
    const t = fakeTab('tab-1');
    await startUserRecording(t.tab, { keyStyle: 'mac' }, deps());
    const late: unknown[] = [];
    await feature.onAttach?.(t.tab, { push: (output: unknown) => late.push(output) } as unknown as ViewerHandle, {} as never);
    expect(late).toEqual([
      {
        type: 'recordingState',
        recording: {
          startedAt: new Date(NOW).toISOString(),
          endsAt: new Date(NOW + BROWSER_USER_RECORDING_MAX_MS).toISOString(),
          by: 'user',
          frameRate: 30,
          showInput: true,
        },
        ended: null,
      },
    ]);
  });
});
