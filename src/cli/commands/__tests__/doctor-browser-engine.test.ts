import { describe, expect, it } from 'vitest';

import { checkBrowserEngine } from '../doctor-browser-engine.js';

const MISSING = {
  ok: false,
  reason: 'engine_not_installed',
  message: "Overdeck's browser engine (Chromium) is not installed on this machine.",
  fixCommand: null,
} as const;

describe('checkBrowserEngine (PAN-6336)', () => {
  it('reports a ready engine with its version, provider and path', async () => {
    const rows = await checkBrowserEngine({
      resolve: async () => ({ ok: true, provider: 'bundled', executablePath: '/cache/ms-playwright/chromium-1243/chrome', version: '153.0.8010.12' }),
      readRecord: async () => null,
    });
    expect(rows).toEqual([
      { name: 'Browser engine', status: 'ok', message: 'Chromium 153.0.8010.12 (bundled) at /cache/ms-playwright/chromium-1243/chrome' },
    ]);
  });

  it('warns about a missing engine with the failed last install attempt and pan sync as the fix', async () => {
    const rows = await checkBrowserEngine({
      resolve: async () => MISSING,
      readRecord: async () => ({ finishedAt: '2026-12-08T10:00:00Z', trigger: 'sync', ok: false, message: 'download failed' }),
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ name: 'Browser engine', status: 'warn', fix: 'pan sync' });
    expect(rows[0]?.message).toContain(MISSING.message);
    expect(rows[0]?.message).toContain('2026-12-08T10:00:00Z');
    expect(rows[0]?.message).toContain('download failed');
  });

  it('names no attempt when the last install succeeded or none was recorded', async () => {
    for (const record of [null, { finishedAt: '2026-12-08T10:00:00Z', trigger: 'install' as const, ok: true, message: null }]) {
      const rows = await checkBrowserEngine({ resolve: async () => MISSING, readRecord: async () => record });
      expect(rows).toEqual([{ name: 'Browser engine', status: 'warn', message: MISSING.message, fix: 'pan sync' }]);
    }
  });

  it('warns about other reasons without a fix', async () => {
    const message = 'Overdeck has no browser engine for freebsd.';
    const rows = await checkBrowserEngine({
      resolve: async () => ({ ok: false, reason: 'unsupported_platform', message, fixCommand: null }),
      readRecord: async () => null,
    });
    expect(rows).toEqual([{ name: 'Browser engine', status: 'warn', message }]);
    expect(rows[0]).not.toHaveProperty('fix');
  });

  it('warns when the check itself fails', async () => {
    const rows = await checkBrowserEngine({
      resolve: async () => {
        throw new Error('boom');
      },
    });
    expect(rows).toEqual([{ name: 'Browser engine', status: 'warn', message: 'Could not check the browser engine: boom' }]);
  });
});
