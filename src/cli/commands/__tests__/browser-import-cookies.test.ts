import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { callDashboard } = vi.hoisted(() => ({ callDashboard: vi.fn() }));
vi.mock('../dashboard-call.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../dashboard-call.js')>()),
  callDashboard,
}));

import { Command } from 'commander';

import { registerBrowserCommands } from '../browser.js';
import { IMPORT_STATUS_POLL_MS } from '../browser-import-cookies.js';

// PAN-6045 WI-17: pan browser import-cookies (§5.16).

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

const run = async (...args: string[]) => {
  const program = new Command();
  program.exitOverride();
  registerBrowserCommands(program);
  await program.parseAsync(['node', 'pan', 'browser', 'import-cookies', ...args]);
};

const sources = {
  machine: 'devbox',
  platform: 'linux',
  policy: { allowed: true, message: null, organization: null, supportUrl: null },
  lastImport: null,
  importedProfileIds: [],
  sources: [
    { id: 'chrome', name: 'Chrome', engine: 'chromium', blocked: null, profiles: [{ directory: 'Default', name: 'Personal', cookieCount: 12 }] },
    { id: 'edge', name: 'Microsoft Edge', engine: 'chromium', blocked: 'appBoundEncryption', profiles: [{ directory: 'Default', name: 'Default', cookieCount: null }] },
  ],
};

const check = { checkId: 'c-1', sourceLabel: 'Chrome · Personal', sourceName: 'Chrome', total: 4, importable: 3, skippedGoogle: 1, skippedInvalid: 0, domains: ['a.test'], moreDomains: 0 };
const status = (state: string, result: unknown = null, failure: unknown = null) => ({
  checkId: 'c-1', state, total: 3, written: state === 'running' ? 1 : 3, currentDomain: null, result, failure,
});

describe('pan browser import-cookies (PAN-6045)', () => {
  let errors: string[];
  let logs: string[];
  let dir: string;

  beforeEach(() => {
    callDashboard.mockReset();
    errors = [];
    logs = [];
    vi.spyOn(console, 'error').mockImplementation((line: string) => void errors.push(line));
    vi.spyOn(console, 'log').mockImplementation((line: string) => void logs.push(line));
    process.exitCode = undefined;
    dir = mkdtempSync(join(tmpdir(), 'pan-6045-cli-'));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    process.exitCode = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  it('--list prints one line per source profile and the reason a source is blocked', async () => {
    callDashboard.mockResolvedValueOnce(json(200, sources));
    await run('--list');
    expect(callDashboard).toHaveBeenCalledWith('/api/browser/cookie-import/sources', { method: 'GET' });
    expect(logs).toEqual([
      'Browsers on this machine (devbox):',
      'chrome  Chrome  Default (Personal)  12',
      "edge  Microsoft Edge  Default (Default)  —  (blocked: can't be read: Chrome 127 and later lock cookies with an app-bound key)",
    ]);
  });

  it('imports from chrome into Default: check, run, poll every 250 ms, print the done copy', async () => {
    vi.useFakeTimers();
    callDashboard
      .mockResolvedValueOnce(json(200, sources))
      .mockResolvedValueOnce(json(200, check))
      .mockResolvedValueOnce(json(202, status('running')))
      .mockResolvedValueOnce(json(200, status('running')))
      .mockResolvedValueOnce(
        json(200, status('done', { profileId: 'default', profileName: 'Default', imported: 3, skipped: 0, skippedGoogle: 0, skippedInvalid: 0, skippedDomains: [] })),
      );
    const done = run('chrome', '--into', 'default');
    await vi.advanceTimersByTimeAsync(IMPORT_STATUS_POLL_MS * 2);
    await done;
    expect(callDashboard.mock.calls.map(([path, init]) => [path, (init as { method: string }).method])).toEqual([
      ['/api/browser/cookie-import/sources', 'GET'],
      ['/api/browser/cookie-import/check', 'POST'],
      ['/api/browser/cookie-import/c-1/run', 'POST'],
      ['/api/browser/cookie-import/c-1', 'GET'],
      ['/api/browser/cookie-import/c-1', 'GET'],
    ]);
    expect(callDashboard.mock.calls[1]?.[1]).toEqual({ method: 'POST', body: { kind: 'browser', sourceId: 'chrome', profileDirectory: 'Default' } });
    expect(callDashboard.mock.calls[2]?.[1]).toEqual({ method: 'POST', body: { target: { kind: 'existing', profileId: 'default' } } });
    expect(logs).toEqual([
      'Checked Chrome · Personal: 3 cookies to import, 1 Google and 0 invalid skipped.',
      'Imported 3 cookies into Default.',
    ]);
    expect(process.exitCode).toBeUndefined();
  });

  it('prints a refusal\'s message and exits 1', async () => {
    callDashboard.mockResolvedValueOnce(
      json(409, { error: 'cookie_import_failed', reason: 'browserRunning', title: 'Close Chrome to import its cookies', message: 'Chrome locks its cookie file while it runs.' }),
    );
    await run('chrome', '--source-profile', 'Default', '--new', 'Work');
    expect(errors).toEqual(['Chrome locks its cookie file while it runs.']);
    expect(process.exitCode).toBe(1);
  });

  it('refuses both --into and --new, without calling the dashboard', async () => {
    await run('chrome', '--into', 'default', '--new', 'Work');
    expect(errors[0]).toContain('--into <profileId> or --new <name>');
    expect(process.exitCode).toBe(1);
    expect(callDashboard).not.toHaveBeenCalled();
  });

  it('--file posts the file name and text to the check route', async () => {
    const file = join(dir, 'export.json');
    writeFileSync(file, '[{"name":"n","value":"v","domain":"a.test"}]');
    callDashboard
      .mockResolvedValueOnce(json(200, { ...check, sourceLabel: 'export.json' }))
      .mockResolvedValueOnce(
        json(202, status('done', { profileId: 'p-1', profileName: 'Work', imported: 1, skipped: 2, skippedGoogle: 1, skippedInvalid: 1, skippedDomains: [] })),
      );
    await run('--file', file, '--new', 'Work');
    expect(callDashboard.mock.calls[0]).toEqual([
      '/api/browser/cookie-import/check',
      { method: 'POST', body: { kind: 'file', fileName: 'export.json', text: '[{"name":"n","value":"v","domain":"a.test"}]' } },
    ]);
    expect(logs.at(-1)).toBe('Imported 1 cookies into Work. Skipped 2: 1 Google, 1 invalid.');
  });
});
