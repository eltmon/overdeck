import { describe, expect, it } from 'vitest';
import { deriveTtsControlView, isTtsControlSnapshot, type TtsControlSnapshot, type TtsControlViewInput } from './ttsControlModel';

function snapshot(overrides: Partial<TtsControlSnapshot> = {}, daemon: Partial<TtsControlSnapshot['daemon']> = {}): TtsControlSnapshot {
  return {
    enabled: true,
    muted: false,
    volume: 0.8,
    speaking: false,
    mutedIssueCount: 0,
    ...overrides,
    daemon: { phase: 'healthy', pid: 4321, ...daemon },
  };
}

const NOT_PAUSED = { paused: false, until: null };

function view(input: Partial<TtsControlViewInput>) {
  return deriveTtsControlView({
    snapshot: undefined,
    failed: false,
    pause: NOT_PAUSED,
    formatUntil: (until) => `at ${until}`,
    ...input,
  });
}

describe('deriveTtsControlView', () => {
  it.each([
    {
      name: 'off',
      input: { snapshot: snapshot({ enabled: false, muted: true }) },
      expected: { state: 'off', glyph: 'off', tone: 'muted', pressed: false, animate: false, statusText: 'TTS is off. Turn it on in TTS settings.' },
    },
    {
      name: 'muted',
      input: { snapshot: snapshot({ muted: true, speaking: true }), pause: { paused: true, until: null } },
      expected: { state: 'muted', glyph: 'muted', tone: 'foreground', pressed: true, animate: false, statusText: 'Muted. New announcements are dropped, not saved for later.' },
    },
    {
      name: 'muted with the daemon stopped',
      input: { snapshot: snapshot({ muted: true }, { phase: 'stopped', error: 'daemon not running' }) },
      expected: {
        state: 'muted',
        glyph: 'muted',
        tone: 'warning',
        pressed: true,
        statusText: 'Muted. New announcements are dropped, not saved for later. The TTS daemon is not running: daemon not running.',
      },
    },
    {
      name: 'paused until a time',
      input: { snapshot: snapshot(), pause: { paused: true, until: '21:00' } },
      expected: { state: 'paused', glyph: 'muted', tone: 'muted', pressed: false, statusText: 'Paused with notifications until at 21:00.' },
    },
    {
      name: 'paused until resumed',
      input: { snapshot: snapshot(), pause: { paused: true, until: null } },
      expected: { state: 'paused', pressed: false, statusText: 'Paused with notifications until you resume them.' },
    },
    {
      name: 'unavailable: daemon stopped',
      input: { snapshot: snapshot({}, { phase: 'stopped' }) },
      expected: { state: 'unavailable', glyph: 'level-2', tone: 'warning', pressed: false, statusText: 'The TTS daemon is not running. Announcements are not spoken.' },
    },
    {
      name: 'unavailable: daemon unhealthy with an error',
      input: { snapshot: snapshot({}, { phase: 'unhealthy', error: 'daemon unhealthy' }) },
      expected: { state: 'unavailable', tone: 'warning', statusText: 'The TTS daemon is not running: daemon unhealthy. Announcements are not spoken.' },
    },
    {
      name: 'unavailable: daemon starting',
      input: { snapshot: snapshot({}, { phase: 'starting' }) },
      expected: { state: 'unavailable', tone: 'muted', statusText: 'The TTS daemon is starting. Announcements are not spoken.' },
    },
    {
      name: 'unavailable: status fetch failed',
      input: { snapshot: snapshot(), failed: true },
      expected: { state: 'unavailable', tone: 'warning', pressed: false, statusText: 'Could not read the TTS status.' },
    },
    {
      name: 'unavailable: first fetch still loading',
      input: { snapshot: undefined },
      expected: { state: 'unavailable', tone: 'muted', statusText: 'Checking TTS…', muteLabel: 'Mute text-to-speech' },
    },
    {
      name: 'speaking',
      input: { snapshot: snapshot({ speaking: true }) },
      expected: { state: 'speaking', glyph: 'level-2', tone: 'foreground', pressed: false, animate: true, statusText: 'Speaking now.' },
    },
    {
      name: 'idle',
      input: { snapshot: snapshot() },
      expected: { state: 'idle', glyph: 'level-2', tone: 'muted', pressed: false, animate: false, statusText: 'On. Waiting for the next announcement.', muteLabel: 'Mute text-to-speech' },
    },
  ])('$name', ({ input, expected }) => {
    expect(view(input as Partial<TtsControlViewInput>)).toMatchObject(expected);
  });

  it.each([
    { volume: 0, glyph: 'level-0' },
    { volume: 0.3, glyph: 'level-1' },
    { volume: 0.8, glyph: 'level-2' },
  ])('shows glyph $glyph at volume $volume', ({ volume, glyph }) => {
    expect(view({ snapshot: snapshot({ volume }) }).glyph).toBe(glyph);
  });

  it('only a global mute is pressed; a notification pause is not', () => {
    expect(view({ snapshot: snapshot({ muted: true }) }).pressed).toBe(true);
    expect(view({ snapshot: snapshot(), pause: { paused: true, until: null } }).pressed).toBe(false);
  });

  it('labels the mute button by the stored mute', () => {
    expect(view({ snapshot: snapshot({ muted: true }) }).muteLabel).toBe('Unmute text-to-speech');
    expect(view({ snapshot: snapshot({ muted: false }) }).muteLabel).toBe('Mute text-to-speech');
  });
});

describe('isTtsControlSnapshot', () => {
  it('accepts a server snapshot', () => {
    expect(isTtsControlSnapshot(snapshot())).toBe(true);
    expect(isTtsControlSnapshot(snapshot({}, { phase: 'stopped', pid: null }))).toBe(true);
  });

  it.each([
    ['an empty object', {}],
    ['null', null],
    ['a missing daemon', { ...snapshot(), daemon: undefined }],
    ['an unknown phase', snapshot({}, { phase: 'sleeping' as TtsControlSnapshot['daemon']['phase'] })],
    ['a string volume', { ...snapshot(), volume: '0.4' }],
  ])('rejects %s', (_name, value) => {
    expect(isTtsControlSnapshot(value)).toBe(false);
  });
});
