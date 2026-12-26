import { Effect } from 'effect';
import { HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NormalizedTtsDaemonConfig } from '../../../../lib/config-yaml.js';

const controlMocks = vi.hoisted(() => ({
  calls: [] as string[],
  isTtsMuted: vi.fn(() => false),
  writeTtsMuted: vi.fn(),
  writeTtsVolume: vi.fn(async () => undefined),
  clearTtsPlaybackQueue: vi.fn(),
  getTtsDaemonStatus: vi.fn(),
  stopTtsDaemonPlayback: vi.fn(async () => 'ok' as const),
  setTtsDaemonPlaybackVolume: vi.fn(async () => 'ok' as const),
  getTtsRuntimeConfig: vi.fn(),
  refreshTtsRuntimeConfig: vi.fn(async () => undefined),
  realGetTtsRuntimeConfig: undefined as undefined | (() => NormalizedTtsDaemonConfig),
}));

vi.mock('../../../../lib/tts-control.js', () => ({
  isTtsMuted: controlMocks.isTtsMuted,
  writeTtsMuted: controlMocks.writeTtsMuted,
  writeTtsVolume: controlMocks.writeTtsVolume,
}));

vi.mock('../../services/tts-playback.js', () => ({
  clearTtsPlaybackQueue: controlMocks.clearTtsPlaybackQueue,
}));

vi.mock('../../../../lib/tts-daemon.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/tts-daemon.js')>()),
  getTtsDaemonStatus: controlMocks.getTtsDaemonStatus,
  stopTtsDaemonPlayback: controlMocks.stopTtsDaemonPlayback,
  setTtsDaemonPlaybackVolume: controlMocks.setTtsDaemonPlaybackVolume,
}));

// The runtime config stays real for the existing tests; the PAN-6650 tests pin it.
vi.mock('../../services/tts-runtime-config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/tts-runtime-config.js')>();
  controlMocks.realGetTtsRuntimeConfig = actual.getTtsRuntimeConfig;
  controlMocks.getTtsRuntimeConfig.mockImplementation(actual.getTtsRuntimeConfig);
  return {
    ...actual,
    getTtsRuntimeConfig: controlMocks.getTtsRuntimeConfig,
    refreshTtsRuntimeConfig: controlMocks.refreshTtsRuntimeConfig,
  };
});

import {
  applyTtsControlUpdate,
  checkTtsHealth,
  clearTtsVoices,
  createTtsVoice,
  EXTRACT_EMBEDDING_TIMEOUT_MS,
  extractTtsEmbedding,
  getTtsControlState,
  listTtsVoices,
  originErrorResponse,
  QWEN_TTS_SPEAKER_EMBEDDING_MAX_DIMS,
  parseCreateTtsVoiceInput,
  parseExtractEmbeddingInput,
  parseSpeakTtsInput,
  parseTtsControlUpdate,
  readCappedTtsBodyText,
  removeTtsVoice,
  speakTts,
} from '../tts.js';
import { setPageStatusWake } from '../../services/page-status-wake.js';
import type { TtsVoice } from '../../../../lib/tts-voices.js';
import { _resetTrustedOriginsForTests } from '../origin-validation.js';

function responseJson(response: { body: unknown }): unknown {
  const body = response.body as { body?: Uint8Array } | null;
  const text = body?.body ? new TextDecoder().decode(body.body) : '{}';
  return JSON.parse(text);
}

describe('checkTtsHealth', () => {
  it('returns daemon health details when the daemon responds', async () => {
    const fetchImpl = vi.fn(async () => new Response(
      JSON.stringify({ queue: 2, model: 'qwen3-tts' }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ));

    await expect(checkTtsHealth({ fetch: fetchImpl, host: '127.0.0.1', port: 8787 })).resolves.toEqual({
      ok: true,
      running: true,
      pid: null,
      phase: 'healthy',
      daemonHost: '127.0.0.1',
      daemonPort: 8787,
      ttsEnabled: false,
      queue: 2,
      queueDepth: 2,
      model: 'qwen3-tts',
    });
    expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:8787/health', expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });

  it('returns ok false when the daemon is unreachable', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    });

    await expect(checkTtsHealth({ fetch: fetchImpl, host: '127.0.0.1', port: 8787 })).resolves.toEqual({
      ok: false,
      running: false,
      pid: null,
      phase: 'stopped',
      daemonHost: '127.0.0.1',
      daemonPort: 8787,
      ttsEnabled: false,
      error: 'daemon unreachable',
    });
  });

  it('returns ok false for non-2xx daemon responses', async () => {
    const fetchImpl = vi.fn(async () => new Response('not ready', { status: 503 }));

    await expect(checkTtsHealth({ fetch: fetchImpl, host: '127.0.0.1', port: 8787 })).resolves.toEqual({
      ok: false,
      running: false,
      pid: null,
      phase: 'stopped',
      daemonHost: '127.0.0.1',
      daemonPort: 8787,
      ttsEnabled: false,
      error: 'daemon unreachable',
    });
  });
});

describe('TTS request body limits', () => {
  it('returns the request body text under the cap', async () => {
    const fakeRequest = {
      text: Effect.succeed('hello'),
    } as unknown as HttpServerRequest.HttpServerRequest;

    const result = await Effect.runPromise(readCappedTtsBodyText(fakeRequest, 64));
    expect(result).toEqual({ ok: true, text: 'hello' });
  });

  it('rejects bodies past the route cap with 413', async () => {
    const fakeRequest = {
      text: Effect.succeed('x'.repeat(65)),
    } as unknown as HttpServerRequest.HttpServerRequest;

    const result = await Effect.runPromise(readCappedTtsBodyText(fakeRequest, 64));
    expect(result).toEqual({ ok: false, status: 413, error: 'TTS request too large' });
  });
});

describe('TTS mutation origin guard', () => {
  it('rejects mutation requests with missing or untrusted origins', async () => {
    const missingOrigin = originErrorResponse({ method: 'POST', headers: {} } as never);
    expect(missingOrigin?.status).toBe(403);
    expect(responseJson(missingOrigin!)).toEqual({ error: 'Missing origin' });

    const invalidOrigin = originErrorResponse({
      method: 'DELETE',
      headers: { origin: 'https://evil.example' },
    } as never);
    expect(invalidOrigin?.status).toBe(403);
    expect(responseJson(invalidOrigin!)).toEqual({ error: 'Invalid origin' });
  });

  it('allows mutation requests from trusted origins', () => {
    const previousPort = process.env['API_PORT'];
    process.env['API_PORT'] = '3011';
    _resetTrustedOriginsForTests();

    try {
      expect(originErrorResponse({
        method: 'POST',
        headers: { origin: 'http://localhost:3011' },
      } as never)).toBeUndefined();
    } finally {
      if (previousPort === undefined) delete process.env['API_PORT'];
      else process.env['API_PORT'] = previousPort;
      _resetTrustedOriginsForTests();
    }
  });
});

describe('TTS voice routes helpers', () => {
  it('lists voices without embedding fields', async () => {
    const voices: TtsVoice[] = [
      {
        id: 'voice-1',
        name: 'Narrator',
        kind: 'clone',
        createdAt: '2026-05-16T00:00:00.000Z',
        description: 'warm',
        embedding: [0.1, 0.2],
      },
    ];

    await expect(listTtsVoices({ loadVoices: async () => voices as never })).resolves.toEqual([
      {
        id: 'voice-1',
        name: 'Narrator',
        kind: 'clone',
        createdAt: '2026-05-16T00:00:00.000Z',
        description: 'warm',
      },
    ]);
  });

  it('parses and creates a voice record', async () => {
    const body = {
      name: 'Preset voice',
      kind: 'preset',
      presetName: 'vivian',
      instruct: 'clear and calm',
    };
    const input = parseCreateTtsVoiceInput(body);
    expect(input).toEqual(body);

    const addVoice = vi.fn(async (voice) => ({
      ...voice,
      id: 'voice-2',
      createdAt: '2026-05-16T00:01:00.000Z',
    }));

    await expect(createTtsVoice(input!, { addVoice: addVoice as never })).resolves.toEqual({
      id: 'voice-2',
      createdAt: '2026-05-16T00:01:00.000Z',
      ...body,
    });
    expect(addVoice).toHaveBeenCalledWith(body);
  });

  it('accepts clone voices with non-empty embeddings', () => {
    expect(parseCreateTtsVoiceInput({
      name: 'Clone voice',
      kind: 'clone',
      embedding: [0.1, 0.2],
    })).toEqual({
      name: 'Clone voice',
      kind: 'clone',
      embedding: [0.1, 0.2],
    });
  });

  it('rejects invalid voice create payloads', () => {
    expect(parseCreateTtsVoiceInput({ name: '', kind: 'preset' })).toBeUndefined();
    expect(parseCreateTtsVoiceInput({ name: 'Bad', kind: 'robot' })).toBeUndefined();
    expect(parseCreateTtsVoiceInput({ name: 'Bad', kind: 'clone' })).toBeUndefined();
    expect(parseCreateTtsVoiceInput({ name: 'Bad', kind: 'clone', embedding: [] })).toBeUndefined();
    expect(parseCreateTtsVoiceInput({ name: 'Bad', kind: 'clone', embedding: ['x'] })).toBeUndefined();
    expect(parseCreateTtsVoiceInput({ name: 'Bad', kind: 'clone', embedding: [Number.POSITIVE_INFINITY] })).toBeUndefined();
    expect(parseCreateTtsVoiceInput({
      name: 'Bad',
      kind: 'clone',
      embedding: Array.from({ length: QWEN_TTS_SPEAKER_EMBEDDING_MAX_DIMS + 1 }, () => 0),
    })).toBeUndefined();
  });

  it('deletes voices and reports unknown ids', async () => {
    const deleteVoice = vi.fn(async (id: string) => id === 'voice-1');

    await expect(removeTtsVoice('voice-1', { deleteVoice: deleteVoice as never })).resolves.toBe(true);
    await expect(removeTtsVoice('missing', { deleteVoice: deleteVoice as never })).resolves.toBe(false);
    expect(deleteVoice).toHaveBeenNthCalledWith(1, 'voice-1');
    expect(deleteVoice).toHaveBeenNthCalledWith(2, 'missing');
  });

  it('clears all voices in one store operation', async () => {
    const clearVoices = vi.fn(async () => 2);

    await expect(clearTtsVoices({ clearVoices: clearVoices as never })).resolves.toBe(2);
    expect(clearVoices).toHaveBeenCalledTimes(1);
  });
});

describe('TTS speak route helpers', () => {
  it('parses a speak request with voice resolution fields', () => {
    expect(parseSpeakTtsInput({
      text: 'PAN-829 passed review',
      source: 'review-specialist',
      eventType: 'issueState.ready',
      issueId: 'PAN-829',
      priority: 1,
      voiceId: 'voice-1',
      preview: true,
    })).toEqual({
      text: 'PAN-829 passed review',
      source: 'review-specialist',
      eventType: 'issueState.ready',
      issueId: 'PAN-829',
      priority: 1,
      voiceId: 'voice-1',
      preview: true,
    });
  });

  it('parses a direct preview speak request', () => {
    expect(parseSpeakTtsInput({
      text: 'preview voice',
      voice: 'Vivian',
      instruct: 'calm',
      volume: 0.4,
      mode: 'custom',
      embedding: [0.1, 0.2],
    })).toEqual({
      text: 'preview voice',
      voice: 'Vivian',
      instruct: 'calm',
      volume: 0.4,
      mode: 'custom',
      embedding: [0.1, 0.2],
    });
  });

  it('rejects invalid speak payloads', () => {
    expect(parseSpeakTtsInput({ text: '' })).toBeUndefined();
    expect(parseSpeakTtsInput({ text: 'x'.repeat(4_097) })).toBeUndefined();
    expect(parseSpeakTtsInput({ text: 'bad', mode: 'robot' })).toBeUndefined();
    expect(parseSpeakTtsInput({ text: 'bad', preview: 'yes' })).toBeUndefined();
    expect(parseSpeakTtsInput({ text: 'bad', volume: 2 })).toBeUndefined();
    expect(parseSpeakTtsInput({ text: 'bad', embedding: ['x'] })).toBeUndefined();
    expect(parseSpeakTtsInput({ text: 'bad', embedding: [Number.NaN] })).toBeUndefined();
    expect(parseSpeakTtsInput({
      text: 'bad',
      embedding: Array.from({ length: QWEN_TTS_SPEAKER_EMBEDDING_MAX_DIMS + 1 }, () => 0),
    })).toBeUndefined();
  });

  it('returns 200 with spoken true when the resolver speaks', async () => {
    const resolve = vi.fn(async () => 'spoken' as const);

    await expect(speakTts({ text: 'hello' }, { resolveAndSpeak: resolve })).resolves.toEqual({
      status: 200,
      body: { spoken: true, result: 'spoken' },
    });
    expect(resolve).toHaveBeenCalledWith({ text: 'hello' });
  });

  it('returns 200 with spoken false for muted and no-voice results', async () => {
    await expect(speakTts({ text: 'hello' }, { resolveAndSpeak: vi.fn(async () => 'muted' as const) })).resolves.toEqual({
      status: 200,
      body: { spoken: false, result: 'muted' },
    });

    await expect(speakTts({ text: 'hello' }, { resolveAndSpeak: vi.fn(async () => 'no-voice' as const) })).resolves.toEqual({
      status: 200,
      body: { spoken: false, result: 'no-voice' },
    });
  });

  it.each([['spoken', 1], ['muted', 0], ['no-voice', 0], ['daemon-unavailable', 0]] as const)('for a result %s, tells the open pages %i times that it speaks (PAN-7355)', async (result, wakes) => {
    const woken = vi.fn();
    setPageStatusWake(woken);
    await speakTts({ text: 'hello' }, { resolveAndSpeak: vi.fn(async () => result) });
    setPageStatusWake(() => {});
    expect(woken.mock.calls).toEqual(Array.from({ length: wakes }, () => ['ttsControl']));
  });

  it('returns 503 when the daemon is unavailable', async () => {
    await expect(speakTts({ text: 'hello' }, { resolveAndSpeak: vi.fn(async () => 'daemon-unavailable' as const) })).resolves.toEqual({
      status: 503,
      body: { spoken: false, result: 'daemon-unavailable', error: 'TTS daemon unavailable' },
    });
  });
});

describe('TTS embedding extraction route helpers', () => {
  it('parses extraction requests', () => {
    expect(parseExtractEmbeddingInput({ design: 'warm narrator', text: 'sample text' })).toEqual({
      design: 'warm narrator',
      text: 'sample text',
    });
  });

  it('rejects invalid extraction requests', () => {
    expect(parseExtractEmbeddingInput({ design: '', text: 'sample text' })).toBeUndefined();
    expect(parseExtractEmbeddingInput({ design: 'warm narrator', text: '' })).toBeUndefined();
    expect(parseExtractEmbeddingInput({ design: 1, text: 'sample text' })).toBeUndefined();
    expect(parseExtractEmbeddingInput({ design: 'x'.repeat(2_001), text: 'sample text' })).toBeUndefined();
    expect(parseExtractEmbeddingInput({ design: 'warm narrator', text: 'x'.repeat(2_001) })).toBeUndefined();
  });

  it('proxies extraction requests to the daemon with a 60-second timeout', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ embedding: [0.1, 0.2] }), { status: 200 }));

    await expect(extractTtsEmbedding({ design: 'warm narrator', text: 'sample text' }, {
      fetch: fetchImpl,
      host: '127.0.0.1',
      port: 8787,
    })).resolves.toEqual({ status: 200, body: { embedding: [0.1, 0.2] } });

    expect(EXTRACT_EMBEDDING_TIMEOUT_MS).toBe(60_000);
    expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:8787/extract-embedding', {
      method: 'POST',
      headers: expect.objectContaining({ 'Content-Type': 'application/json', 'X-Overdeck-TTS-Token': expect.any(String) }),
      body: JSON.stringify({ design: 'warm narrator', text: 'sample text' }),
      signal: expect.any(AbortSignal),
    });
  });

  it('returns 503 when the daemon is unreachable', async () => {
    const fetchImpl = vi.fn(async () => { throw new Error('ECONNREFUSED'); });

    await expect(extractTtsEmbedding({ design: 'warm narrator', text: 'sample text' }, {
      fetch: fetchImpl,
      host: '127.0.0.1',
      port: 8787,
    })).resolves.toEqual({ status: 503, body: { error: 'TTS daemon unavailable' } });
  });
});

describe('TTS control (PAN-6650)', () => {
  const controlConfig = (overrides: Partial<NormalizedTtsDaemonConfig> = {}): NormalizedTtsDaemonConfig => ({
    enabled: true,
    voice: '',
    volume: 0.7,
    rate: 1,
    maxChars: 140,
    dropInfoWhenFull: true,
    daemonHost: '127.0.0.1',
    daemonPort: 8787,
    daemonAutoStart: false,
    voiceMap: {},
    mutedSources: [],
    utteranceTemplates: {},
    mutedIssues: ['PAN-1', 'PAN-2'],
    ...overrides,
  });

  let config: NormalizedTtsDaemonConfig;

  beforeEach(() => {
    config = controlConfig();
    controlMocks.calls.length = 0;
    controlMocks.getTtsRuntimeConfig.mockImplementation(() => config);
    controlMocks.isTtsMuted.mockReturnValue(false);
    controlMocks.writeTtsVolume.mockImplementation(async () => {
      await Promise.resolve();
      controlMocks.calls.push('writeTtsVolume');
    });
    controlMocks.setTtsDaemonPlaybackVolume.mockImplementation(async () => {
      controlMocks.calls.push('setTtsDaemonPlaybackVolume');
      return 'ok';
    });
    controlMocks.stopTtsDaemonPlayback.mockResolvedValue('ok');
    controlMocks.getTtsDaemonStatus.mockResolvedValue({
      ok: true,
      running: true,
      pid: 4321,
      phase: 'healthy',
      daemonHost: '127.0.0.1',
      daemonPort: 8787,
      queueDepth: 0,
      speaking: true,
      model: 'qwen3-tts',
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
    if (controlMocks.realGetTtsRuntimeConfig) {
      controlMocks.getTtsRuntimeConfig.mockImplementation(controlMocks.realGetTtsRuntimeConfig);
    }
  });

  it('parseTtsControlUpdate accepts mute and volume updates', () => {
    expect(parseTtsControlUpdate({ muted: true })).toEqual({ muted: true });
    expect(parseTtsControlUpdate({ volume: 0.4 })).toEqual({ volume: 0.4 });
    expect(parseTtsControlUpdate({ muted: false, volume: 0 })).toEqual({ muted: false, volume: 0 });
  });

  it('parseTtsControlUpdate rejects empty, out-of-range, mistyped and unknown input', () => {
    for (const body of [{}, { volume: 1.5 }, { volume: -0.1 }, { volume: '0.4' }, { volume: Number.NaN }, { muted: 'yes' }, { other: 1 }, { muted: true, other: 1 }, null, [], 'muted']) {
      expect(parseTtsControlUpdate(body), JSON.stringify(body)).toBeUndefined();
    }
  });

  it('muting stores the mute, empties the playback queue and stops the daemon', async () => {
    await applyTtsControlUpdate({ muted: true });

    expect(controlMocks.writeTtsMuted).toHaveBeenCalledWith(true);
    expect(controlMocks.clearTtsPlaybackQueue).toHaveBeenCalledTimes(1);
    expect(controlMocks.stopTtsDaemonPlayback).toHaveBeenCalledWith(config);
  });

  it('unmuting never stops the daemon', async () => {
    await applyTtsControlUpdate({ muted: false });

    expect(controlMocks.writeTtsMuted).toHaveBeenCalledWith(false);
    expect(controlMocks.clearTtsPlaybackQueue).not.toHaveBeenCalled();
    expect(controlMocks.stopTtsDaemonPlayback).not.toHaveBeenCalled();
  });

  it('writes the volume to config before applying it to the daemon', async () => {
    await applyTtsControlUpdate({ volume: 0.4 });

    expect(controlMocks.writeTtsVolume).toHaveBeenCalledWith(0.4);
    expect(controlMocks.refreshTtsRuntimeConfig).toHaveBeenCalled();
    expect(controlMocks.setTtsDaemonPlaybackVolume).toHaveBeenCalledWith(config, 0.4);
    expect(controlMocks.calls).toEqual(['writeTtsVolume', 'setTtsDaemonPlaybackVolume']);
  });

  it('warns once when the daemon predates the control endpoints', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    controlMocks.stopTtsDaemonPlayback.mockResolvedValue('unsupported');
    controlMocks.setTtsDaemonPlaybackVolume.mockResolvedValue('unsupported');

    await applyTtsControlUpdate({ muted: true });
    await applyTtsControlUpdate({ volume: 0.3 });

    const oldDaemonWarnings = warn.mock.calls.filter(([message]) => String(message).includes('run pan tts restart'));
    expect(oldDaemonWarnings).toHaveLength(1);
    warn.mockRestore();
  });

  it('reports the daemon state, volume and per-issue mute count', async () => {
    await expect(getTtsControlState()).resolves.toEqual({
      enabled: true,
      muted: false,
      volume: 0.7,
      speaking: true,
      mutedIssueCount: 2,
      daemon: { phase: 'healthy', error: undefined, model: 'qwen3-tts', queueDepth: 0, pid: 4321, gpuMemoryUsedMb: undefined },
    });
  });

  it('reports not speaking while muted even when the daemon is speaking', async () => {
    controlMocks.isTtsMuted.mockReturnValue(true);

    await expect(getTtsControlState()).resolves.toMatchObject({ muted: true, speaking: false });
  });

  it('skips the daemon probe when TTS is off', async () => {
    config = controlConfig({ enabled: false });

    await expect(getTtsControlState()).resolves.toMatchObject({
      enabled: false,
      speaking: false,
      daemon: { phase: 'stopped', pid: null },
    });
    expect(controlMocks.getTtsDaemonStatus).not.toHaveBeenCalled();
  });
});
