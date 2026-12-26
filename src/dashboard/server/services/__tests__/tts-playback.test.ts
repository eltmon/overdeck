import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NormalizedTtsDaemonConfig } from '../../../../lib/config-yaml.js';

const baseTtsConfig = (): NormalizedTtsDaemonConfig => ({
  enabled: true,
  voice: 'voice-main',
  volume: 1,
  rate: 1,
  maxChars: 140,
  dropInfoWhenFull: true,
  daemonHost: '127.0.0.1',
  daemonPort: 8787,
  daemonAutoStart: false,
  voiceMap: {},
  mutedSources: [],
  utteranceTemplates: {},
  mutedIssues: [],
});

const mocks = vi.hoisted(() => ({
  initEventStore: vi.fn(),
  resolveAndSpeak: vi.fn(),
  getTtsRuntimeConfig: vi.fn(),
  isNotificationsPaused: vi.fn(() => false),
  isTtsMuted: vi.fn(() => false),
  wakePageStatus: vi.fn(),
}));

vi.mock('../page-status-wake.js', () => ({ wakePageStatus: mocks.wakePageStatus }));

vi.mock('../../event-store.js', () => ({
  initEventStore: mocks.initEventStore,
}));

vi.mock('../../../../lib/tts-speak.js', () => ({
  resolveAndSpeak: mocks.resolveAndSpeak,
}));

vi.mock('../tts-runtime-config.js', () => ({
  getTtsRuntimeConfig: mocks.getTtsRuntimeConfig,
}));

vi.mock('../../../../lib/notifications/pause.js', () => ({
  isNotificationsPaused: mocks.isNotificationsPaused,
}));

vi.mock('../../../../lib/tts-control.js', () => ({
  isTtsMuted: mocks.isTtsMuted,
}));

import { clearTtsPlaybackQueue, startTtsPlayback, stopTtsPlayback } from '../tts-playback.js';
import type { StoredEvent } from '../../event-store.js';

describe('TtsPlaybackService', () => {
  let subscribers: Array<(event: StoredEvent) => void>;
  let unsubscribe: ReturnType<typeof vi.fn>;
  let subscribe: ReturnType<typeof vi.fn>;
  let config: NormalizedTtsDaemonConfig;

  beforeEach(() => {
    subscribers = [];
    unsubscribe = vi.fn();
    subscribe = vi.fn((fn: (event: StoredEvent) => void) => {
      subscribers.push(fn);
      return unsubscribe;
    });
    config = baseTtsConfig();

    mocks.getTtsRuntimeConfig.mockImplementation(() => config);
    mocks.initEventStore.mockResolvedValue({ subscribe });
    mocks.resolveAndSpeak.mockResolvedValue('spoken');
    mocks.isNotificationsPaused.mockReturnValue(false);
    mocks.isTtsMuted.mockReturnValue(false);
  });

  afterEach(() => {
    stopTtsPlayback();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it('does not start when tts is disabled', async () => {
    config = { ...config, enabled: false };

    await startTtsPlayback();

    expect(mocks.initEventStore).not.toHaveBeenCalled();
    expect(subscribe).not.toHaveBeenCalled();
  });

  it('calls resolveAndSpeak for each activity.tts event when enabled', async () => {
    await startTtsPlayback();

    subscribers[0]({
      sequence: 1,
      type: 'activity.tts',
      timestamp: '2026-05-16T00:00:00.000Z',
      payload: {
        utterance: 'PAN-829 passed review',
        source: 'review-specialist',
        eventType: 'issueState.ready',
        issueId: 'PAN-829',
        priority: 1,
      },
    });

    await vi.waitFor(() => expect(mocks.resolveAndSpeak).toHaveBeenCalledWith({
      text: 'PAN-829 passed review',
      source: 'review-specialist',
      eventType: 'issueState.ready',
      issueId: 'PAN-829',
      priority: 1,
    }, { config }));
  });

  it('ignores non-tts events', async () => {
    await startTtsPlayback();

    subscribers[0]({
      sequence: 1,
      type: 'activity.entry',
      timestamp: '2026-05-16T00:00:00.000Z',
      payload: { message: 'ignored' },
    });

    expect(mocks.resolveAndSpeak).not.toHaveBeenCalled();
  });

  it('serializes activity.tts playback instead of firing concurrent daemon calls', async () => {
    let resolveFirst: (value: 'spoken') => void = () => undefined;
    mocks.resolveAndSpeak.mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }));
    mocks.resolveAndSpeak.mockResolvedValue('spoken');
    await startTtsPlayback();

    subscribers[0]({ sequence: 1, type: 'activity.tts', timestamp: '2026-05-16T00:00:00.000Z', payload: { utterance: 'first' } });
    subscribers[0]({ sequence: 2, type: 'activity.tts', timestamp: '2026-05-16T00:00:01.000Z', payload: { utterance: 'second' } });

    await vi.waitFor(() => expect(mocks.resolveAndSpeak).toHaveBeenCalledTimes(1));
    resolveFirst('spoken');
    await vi.waitFor(() => expect(mocks.resolveAndSpeak).toHaveBeenCalledTimes(2));
  });

  it('drops routine info events when the queue is full', async () => {
    let resolveFirst: (value: 'spoken') => void = () => undefined;
    mocks.resolveAndSpeak.mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }));
    mocks.resolveAndSpeak.mockResolvedValue('spoken');
    await startTtsPlayback();

    subscribers[0]({ sequence: 1, type: 'activity.tts', timestamp: '2026-05-16T00:00:00.000Z', payload: { utterance: 'first' } });
    for (let i = 0; i < 20; i++) {
      subscribers[0]({ sequence: i + 2, type: 'activity.tts', timestamp: '2026-05-16T00:00:01.000Z', payload: { utterance: `queued ${i}`, priority: 1 } });
    }
    subscribers[0]({ sequence: 30, type: 'activity.tts', timestamp: '2026-05-16T00:00:02.000Z', payload: { utterance: 'routine info', priority: 2 } });

    resolveFirst('spoken');

    await vi.waitFor(() => expect(mocks.resolveAndSpeak).toHaveBeenCalledTimes(21));
    expect(mocks.resolveAndSpeak.mock.calls.map(([input]) => input.text)).not.toContain('routine info');
  });

  it('does not evict important queued speech for equal-priority incoming speech', async () => {
    let resolveFirst: (value: 'spoken') => void = () => undefined;
    mocks.resolveAndSpeak.mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }));
    mocks.resolveAndSpeak.mockResolvedValue('spoken');
    await startTtsPlayback();

    subscribers[0]({ sequence: 1, type: 'activity.tts', timestamp: '2026-05-16T00:00:00.000Z', payload: { utterance: 'first' } });
    for (let i = 0; i < 20; i++) {
      subscribers[0]({ sequence: i + 2, type: 'activity.tts', timestamp: '2026-05-16T00:00:01.000Z', payload: { utterance: `important ${i}`, priority: 1 } });
    }
    subscribers[0]({ sequence: 30, type: 'activity.tts', timestamp: '2026-05-16T00:00:02.000Z', payload: { utterance: 'new important', priority: 1 } });

    resolveFirst('spoken');

    await vi.waitFor(() => expect(mocks.resolveAndSpeak).toHaveBeenCalledTimes(21));
    const spoken = mocks.resolveAndSpeak.mock.calls.map(([input]) => input.text);
    expect(spoken).toContain('important 0');
    expect(spoken).not.toContain('new important');
  });

  it('admits higher-priority speech over lower-priority queued speech', async () => {
    let resolveFirst: (value: 'spoken') => void = () => undefined;
    mocks.resolveAndSpeak.mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }));
    mocks.resolveAndSpeak.mockResolvedValue('spoken');
    await startTtsPlayback();

    subscribers[0]({ sequence: 1, type: 'activity.tts', timestamp: '2026-05-16T00:00:00.000Z', payload: { utterance: 'first' } });
    for (let i = 0; i < 20; i++) {
      subscribers[0]({ sequence: i + 2, type: 'activity.tts', timestamp: '2026-05-16T00:00:01.000Z', payload: { utterance: `important ${i}`, priority: 1 } });
    }
    subscribers[0]({ sequence: 30, type: 'activity.tts', timestamp: '2026-05-16T00:00:02.000Z', payload: { utterance: 'urgent', priority: 0 } });

    resolveFirst('spoken');

    await vi.waitFor(() => expect(mocks.resolveAndSpeak).toHaveBeenCalledTimes(21));
    const spoken = mocks.resolveAndSpeak.mock.calls.map(([input]) => input.text);
    expect(spoken).not.toContain('important 0');
    expect(spoken).toContain('urgent');
  });

  it('clears queued playback on stop', async () => {
    let resolveFirst: (value: 'spoken') => void = () => undefined;
    mocks.resolveAndSpeak.mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }));
    mocks.resolveAndSpeak.mockResolvedValue('spoken');
    await startTtsPlayback();

    subscribers[0]({ sequence: 1, type: 'activity.tts', timestamp: '2026-05-16T00:00:00.000Z', payload: { utterance: 'first' } });
    subscribers[0]({ sequence: 2, type: 'activity.tts', timestamp: '2026-05-16T00:00:01.000Z', payload: { utterance: 'second' } });

    await vi.waitFor(() => expect(mocks.resolveAndSpeak).toHaveBeenCalledTimes(1));
    stopTtsPlayback();
    resolveFirst('spoken');

    await vi.waitFor(() => expect(unsubscribe).toHaveBeenCalledTimes(1));
    expect(mocks.resolveAndSpeak).toHaveBeenCalledTimes(1);
  });

  it('is idempotent and does not double-subscribe', async () => {
    await startTtsPlayback();
    await startTtsPlayback();

    expect(mocks.initEventStore).toHaveBeenCalledTimes(1);
    expect(subscribe).toHaveBeenCalledTimes(1);
  });

  it('unsubscribes on stop', async () => {
    await startTtsPlayback();

    stopTtsPlayback();

    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it.each([['spoken', 1], ['muted', 0], ['daemon-unavailable', 0]])('for a result %s, tells the open pages %i times that it speaks (PAN-7355)', async (result, wakes) => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    mocks.resolveAndSpeak.mockResolvedValue(result);
    await startTtsPlayback();
    subscribers[0]({ sequence: 1, type: 'activity.tts', timestamp: '2026-05-16T00:00:00.000Z', payload: { utterance: 'first' } });
    subscribers[0]({ sequence: 2, type: 'activity.entry', timestamp: '2026-05-16T00:00:00.000Z', payload: { message: 'ignored' } });
    for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
    expect(mocks.resolveAndSpeak).toHaveBeenCalledTimes(1);
    expect(mocks.wakePageStatus.mock.calls).toEqual(Array.from({ length: wakes }, () => ['ttsControl']));
  });

  it('logs and continues when the daemon is unavailable', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    mocks.resolveAndSpeak.mockResolvedValue('daemon-unavailable');
    await startTtsPlayback();

    subscribers[0]({
      sequence: 1,
      type: 'activity.tts',
      timestamp: '2026-05-16T00:00:00.000Z',
      payload: { utterance: 'daemon down' },
    });

    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith('[tts-playback] TTS daemon unavailable'));
  });

  describe('notification pause (PAN-6264)', () => {
    it('never reaches resolveAndSpeak while paused', async () => {
      mocks.isNotificationsPaused.mockReturnValue(true);
      await startTtsPlayback();

      subscribers[0]({
        sequence: 1,
        type: 'activity.tts',
        timestamp: '2026-05-16T00:00:00.000Z',
        payload: { utterance: 'paused' },
      });

      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(mocks.resolveAndSpeak).not.toHaveBeenCalled();
    });

    it('drops the rest of the queue when the pause starts mid-queue', async () => {
      await startTtsPlayback();

      subscribers[0]({ sequence: 1, type: 'activity.tts', timestamp: '2026-05-16T00:00:00.000Z', payload: { utterance: 'first' } });
      subscribers[0]({ sequence: 2, type: 'activity.tts', timestamp: '2026-05-16T00:00:01.000Z', payload: { utterance: 'second' } });
      subscribers[0]({ sequence: 3, type: 'activity.tts', timestamp: '2026-05-16T00:00:02.000Z', payload: { utterance: 'third' } });

      await vi.waitFor(() => expect(mocks.resolveAndSpeak).toHaveBeenCalledTimes(1));
      mocks.isNotificationsPaused.mockReturnValue(true);

      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(mocks.resolveAndSpeak).toHaveBeenCalledTimes(1);
      expect(mocks.resolveAndSpeak.mock.calls.map(([input]) => input.text)).toEqual(['first']);
    });

    it('speaks the next new event on resume, never a dropped one', async () => {
      await startTtsPlayback();

      subscribers[0]({ sequence: 1, type: 'activity.tts', timestamp: '2026-05-16T00:00:00.000Z', payload: { utterance: 'first' } });
      await vi.waitFor(() => expect(mocks.resolveAndSpeak).toHaveBeenCalledTimes(1));

      mocks.isNotificationsPaused.mockReturnValue(true);
      subscribers[0]({ sequence: 2, type: 'activity.tts', timestamp: '2026-05-16T00:00:01.000Z', payload: { utterance: 'dropped' } });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(mocks.resolveAndSpeak).toHaveBeenCalledTimes(1);

      mocks.isNotificationsPaused.mockReturnValue(false);
      subscribers[0]({ sequence: 3, type: 'activity.tts', timestamp: '2026-05-16T00:00:02.000Z', payload: { utterance: 'resumed' } });
      await vi.waitFor(() => expect(mocks.resolveAndSpeak).toHaveBeenCalledTimes(2));
      expect(mocks.resolveAndSpeak.mock.calls.map(([input]) => input.text)).toEqual(['first', 'resumed']);
    });
  });

  describe('global mute (PAN-6650)', () => {
    const activity = (sequence: number, utterance: string): StoredEvent => ({
      sequence,
      type: 'activity.tts',
      timestamp: `2026-05-16T00:00:0${sequence}.000Z`,
      payload: { utterance },
    });
    // Run every pending promise continuation (no timers): enough turns for drainQueue to move to the next event.
    const settle = async (): Promise<void> => {
      for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
    };

    it('never reaches resolveAndSpeak while muted', async () => {
      mocks.isTtsMuted.mockReturnValue(true);
      await startTtsPlayback();

      subscribers[0](activity(1, 'muted'));

      await settle();
      expect(mocks.resolveAndSpeak).not.toHaveBeenCalled();
    });

    it('drops the rest of the queue when mute starts mid-queue', async () => {
      let resolveFirst: (value: string) => void = () => undefined;
      mocks.resolveAndSpeak.mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }));
      await startTtsPlayback();

      subscribers[0](activity(1, 'first'));
      subscribers[0](activity(2, 'second'));
      subscribers[0](activity(3, 'third'));
      expect(mocks.resolveAndSpeak).toHaveBeenCalledTimes(1);

      mocks.isTtsMuted.mockReturnValue(true);
      resolveFirst('spoken');

      await settle();
      expect(mocks.resolveAndSpeak.mock.calls.map(([input]) => input.text)).toEqual(['first']);
    });

    it('clearTtsPlaybackQueue empties queued playback', async () => {
      let resolveFirst: (value: string) => void = () => undefined;
      mocks.resolveAndSpeak.mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }));
      await startTtsPlayback();

      subscribers[0](activity(1, 'first'));
      subscribers[0](activity(2, 'second'));
      subscribers[0](activity(3, 'third'));
      expect(mocks.resolveAndSpeak).toHaveBeenCalledTimes(1);

      clearTtsPlaybackQueue();
      resolveFirst('spoken');

      await settle();
      expect(mocks.resolveAndSpeak.mock.calls.map(([input]) => input.text)).toEqual(['first']);
    });
  });
});
