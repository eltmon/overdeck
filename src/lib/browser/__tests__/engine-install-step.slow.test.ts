/**
 * PAN-6336 AC-1 live checkpoint: `ensureBrowserEngineStep('sync', …)` with the real deps downloads
 * Playwright's Chromium into an empty temporary PLAYWRIGHT_BROWSERS_PATH, and the engine then
 * resolves ready from there. It never touches the real Playwright cache or the real
 * OVERDECK_HOME: both point at new temporary directories, and only those are removed.
 *
 * Runs only with VITEST_INCLUDE_SLOW=1 (it downloads about 170 MB).
 */
import { rmSync } from 'node:fs';

import { afterAll, expect, it, vi } from 'vitest';

const dirs = vi.hoisted(() => {
  // Set before playwright-core loads. Neither directory exists yet: Playwright and the install
  // record create them, and afterAll removes only these two.
  const base = `${process.env.TMPDIR ?? '/tmp'}/pan-6336-${process.pid}-${Date.now()}`;
  const browsers = `${base}-browsers`;
  const home = `${base}-home`;
  process.env.PLAYWRIGHT_BROWSERS_PATH = browsers;
  process.env.OVERDECK_HOME = home;
  return { browsers, home };
});

import { readBrowserConfig } from '../config.js';
import { ensureBrowserEngineStep } from '../engine-install-step.js';
import { readEngineInstallRecord } from '../engine-installer.js';
import { defaultEngineDeps, resolveEngine } from '../engine.js';

afterAll(() => {
  rmSync(dirs.browsers, { recursive: true, force: true });
  rmSync(dirs.home, { recursive: true, force: true });
});

it('downloads the engine into an empty browsers path and resolves it ready', async () => {
  const before = await resolveEngine(defaultEngineDeps(readBrowserConfig()));
  expect(before).toMatchObject({ ok: false, reason: 'engine_not_installed' });

  const lines: string[] = [];
  const spinner = {
    start: (text?: string) => void lines.push(`start ${text ?? ''}`),
    stop: () => undefined,
    succeed: (text?: string) => void lines.push(`succeed ${text ?? ''}`),
    info: (text?: string) => void lines.push(`info ${text ?? ''}`),
    warn: (text?: string) => void lines.push(`warn ${text ?? ''}`),
  };
  await ensureBrowserEngineStep('sync', spinner);

  const after = await resolveEngine(defaultEngineDeps(readBrowserConfig()));
  expect(after, lines.join('\n')).toMatchObject({ ok: true, provider: 'bundled' });
  if (after.ok) expect(after.executablePath.startsWith(`${dirs.browsers}/`)).toBe(true);
  expect(await readEngineInstallRecord(dirs.home)).toMatchObject({ trigger: 'sync', ok: true });
  // Linux root steps may remain on this host; the step then warns instead of succeeding.
  expect(lines.some((line) => line.startsWith('succeed Browser engine ready') || line.includes('root-only setup'))).toBe(true);
}, 15 * 60_000);
