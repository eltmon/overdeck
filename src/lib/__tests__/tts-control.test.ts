/**
 * PAN-6650 WI-3: the global TTS mute row (fail open) and the path-scoped
 * `tts.volume` writer, against a temp OVERDECK_HOME set before the config path
 * is computed.
 */
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';

const { overdeckHome, settings } = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tts-control-'));
  process.env.OVERDECK_HOME = home;
  return {
    overdeckHome: home,
    settings: {
      getSetting: vi.fn<(key: string) => string | null>(() => null),
      setSetting: vi.fn<(key: string, value: string) => void>(),
    },
  };
});

vi.mock('../overdeck/control-settings.js', () => ({
  getSetting: settings.getSetting,
  setSetting: settings.setSetting,
}));

import { TTS_MUTED_KEY, isTtsMuted, writeTtsMuted, writeTtsVolume } from '../tts-control.js';

const configPath = join(overdeckHome, 'config.yaml');

afterAll(() => {
  rmSync(overdeckHome, { recursive: true, force: true });
});

beforeEach(() => {
  settings.getSetting.mockReset();
  settings.setSetting.mockReset();
});

describe('isTtsMuted', () => {
  it('is true only for the stored value 1', () => {
    settings.getSetting.mockReturnValue('1');
    expect(isTtsMuted()).toBe(true);
    expect(settings.getSetting).toHaveBeenCalledWith(TTS_MUTED_KEY);
  });

  it('is false for an empty or missing row', () => {
    settings.getSetting.mockReturnValue('');
    expect(isTtsMuted()).toBe(false);
    settings.getSetting.mockReturnValue(null);
    expect(isTtsMuted()).toBe(false);
  });

  it('fails open when the read throws', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    settings.getSetting.mockImplementation(() => {
      throw new Error('database is locked');
    });
    expect(isTtsMuted()).toBe(false);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('writeTtsMuted', () => {
  it("writes '1' to mute and '' to unmute", () => {
    writeTtsMuted(true);
    writeTtsMuted(false);
    expect(settings.setSetting.mock.calls).toEqual([
      [TTS_MUTED_KEY, '1'],
      [TTS_MUTED_KEY, ''],
    ]);
  });
});

describe('writeTtsVolume', () => {
  it('writes only tts.volume and keeps comments and the other tts keys', async () => {
    writeFileSync(configPath, '# keep this comment\nunrelated_key: keep-me\ntts:\n  enabled: true\n  voice: v1\n');

    await writeTtsVolume(0.4);

    const text = readFileSync(configPath, 'utf8');
    expect(text).toContain('# keep this comment');
    expect(parse(text)).toEqual({
      unrelated_key: 'keep-me',
      tts: { enabled: true, voice: 'v1', volume: 0.4 },
    });
  });

  it('creates the tts block when config.yaml has none', async () => {
    writeFileSync(configPath, 'unrelated_key: keep-me\n');

    await writeTtsVolume(0);

    expect(parse(readFileSync(configPath, 'utf8'))).toEqual({ unrelated_key: 'keep-me', tts: { volume: 0 } });
  });
});
