import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { callDashboard } = vi.hoisted(() => ({ callDashboard: vi.fn() }));
vi.mock('../dashboard-call.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../dashboard-call.js')>()),
  callDashboard,
}));

import { Command } from 'commander';

import { registerBrowserCommands } from '../browser.js';
import { SCALE_MOBILE_REFUSAL } from '../browser-observe.js';

// PAN-6043 WI-19: `pan browser` observe and environment verbs send their route and body.

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

function program() {
  const root = new Command();
  root.exitOverride();
  registerBrowserCommands(root);
  return root;
}

const run = (args: string[]) => program().parseAsync(['node', 'pan', 'browser', ...args]);
const calls = () => callDashboard.mock.calls as Array<[string, { method: string; body?: Record<string, unknown> }]>;
const lastCall = () => calls().at(-1)!;
const withStdin = (text: string) => vi.spyOn(process, 'stdin', 'get').mockReturnValue(Readable.from([Buffer.from(text)]) as unknown as typeof process.stdin);

describe('pan browser observe verbs', () => {
  let logs: string[];
  let errors: string[];

  beforeEach(() => {
    callDashboard.mockReset();
    callDashboard.mockImplementation(async () => json(200, { ok: true }));
    logs = [];
    errors = [];
    vi.spyOn(console, 'log').mockImplementation((line: string) => void logs.push(line));
    vi.spyOn(console, 'error').mockImplementation((line: string) => void errors.push(line));
    process.exitCode = undefined;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  it('set credentials --pass-stdin reads the password from stdin, never argv', async () => {
    withStdin('pw\n');
    const argv = ['set', 'credentials', '--user', 'u', '--pass-stdin', '--tab', 't1'];
    await run(argv);
    expect(lastCall()).toEqual(['/api/browser/agent/emulate', { method: 'POST', body: { tabId: 't1', credentials: { username: 'u', password: 'pw' } } }]);
    expect(argv.some((arg) => arg.includes('pw') && arg !== '--pass-stdin')).toBe(false);
  });

  it('viewport --mobile and --scale exit 2 with the D-9 message and send nothing', async () => {
    await run(['viewport', '--width', '400', '--height', '800', '--mobile']);
    expect(process.exitCode).toBe(2);
    expect(errors).toEqual([SCALE_MOBILE_REFUSAL]);
    process.exitCode = undefined;
    await run(['viewport', '--width', '400', '--height', '800', '--scale', '3']);
    expect(process.exitCode).toBe(2);
    expect(callDashboard).not.toHaveBeenCalled();
    await run(['viewport', '--width', '400', '--height', '800']);
    expect(lastCall()).toEqual(['/api/browser/agent/resize', { method: 'POST', body: { mode: 'freeform', width: 400, height: 800 } }]);
  });

  it('set device posts a preset resize, and set media --color-scheme uses the appearance route', async () => {
    await run(['set', 'device', 'iphone-15', '--landscape']);
    expect(lastCall()).toEqual(['/api/browser/agent/resize', { method: 'POST', body: { mode: 'preset', preset: 'iphone-15', orientation: 'landscape' } }]);
    await run(['set', 'media', '--color-scheme', 'dark', '--reduced-motion', 'reduce', '--type', 'clear']);
    expect(calls().slice(-2)).toEqual([
      ['/api/browser/agent/appearance', { method: 'POST', body: { colorScheme: 'dark' } }],
      ['/api/browser/agent/emulate', { method: 'POST', body: { media: { reducedMotion: 'reduce', type: null } } }],
    ]);
  });

  it('full-screenshot posts fullPage and writes --out', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pan-6043-cli-'));
    try {
      callDashboard.mockImplementation(async () => json(200, { mimeType: 'image/png', data: Buffer.from('png-bytes').toString('base64'), width: 1, height: 1, fullPage: true }));
      const out = join(dir, 'f.png');
      await run(['full-screenshot', '--out', out]);
      expect(lastCall()).toEqual(['/api/browser/agent/screenshot', { method: 'POST', body: { fullPage: true } }]);
      expect(await readFile(out, 'utf8')).toBe('png-bytes');
      expect(logs).toEqual([out]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('storage set --value-stdin reads the value from stdin', async () => {
    withStdin('secret-value\n');
    await run(['storage', 'local', 'set', '--key', 'k', '--value-stdin']);
    expect(lastCall()).toEqual(['/api/browser/agent/storage', { method: 'POST', body: { area: 'local', action: 'set', key: 'k', value: 'secret-value' } }]);
  });

  it('send the other verbs to their routes', async () => {
    await run(['console', '--level', 'error,warning', '--limit', '5']);
    expect(lastCall()).toEqual(['/api/browser/agent/console', { method: 'POST', body: { limit: 5, level: ['error', 'warning'] } }]);
    await run(['network', '--failed', '--url', 'api', '--type', 'xhr']);
    expect(lastCall()[1].body).toEqual({ failedOnly: true, urlIncludes: 'api', resourceType: 'xhr' });
    await run(['capture', 'start', '--bodies']);
    expect(lastCall()).toEqual(['/api/browser/agent/capture', { method: 'POST', body: { action: 'start', includeBodies: true } }]);
    await run(['intercept', 'enable', '--patterns', '**/api/*', '--action', 'fulfill', '--status', '418', '--body', 'tea', '--header', 'X-A: 1']);
    expect(lastCall()[1].body).toEqual({ action: 'enable', patterns: ['**/api/*'], rule: { action: 'fulfill', status: 418, body: 'tea', headers: { 'X-A': '1' } } });
    await run(['intercept', 'disable', '--rule', 'r1']);
    expect(lastCall()[1].body).toEqual({ action: 'disable', ruleId: 'r1' });
    await run(['set', 'offline']);
    expect(lastCall()).toEqual(['/api/browser/agent/emulate', { method: 'POST', body: { offline: true } }]);
    await run(['geolocation', '--latitude', '52.5', '--longitude', '13.4']);
    expect(lastCall()[1].body).toEqual({ geolocation: { latitude: 52.5, longitude: 13.4 } });
    await run(['cookie', 'set', '--name', 'a', '--value', '1', '--same-site', 'Lax']);
    expect(lastCall()).toEqual(['/api/browser/agent/cookies', { method: 'POST', body: { action: 'set', name: 'a', value: '1', sameSite: 'Lax' } }]);
    await run(['clipboard', 'write', '--text', 'hi']);
    expect(lastCall()).toEqual(['/api/browser/agent/clipboard', { method: 'POST', body: { action: 'write', text: 'hi' } }]);
    await run(['pdf', '--format', 'A4']);
    expect(lastCall()).toEqual(['/api/browser/agent/pdf', { method: 'POST', body: { format: 'A4' } }]);
    await run(['download', '--element', 'e5', '--timeout', '2000']);
    expect(lastCall()).toEqual(['/api/browser/agent/download', { method: 'POST', body: { target: { ref: 'e5' }, timeoutMs: 2000 } }]);
    await run(['record', 'stop']);
    expect(lastCall()).toEqual(['/api/browser/agent/recording', { method: 'POST', body: { action: 'stop' } }]);
    await run(['set', 'reset']);
    expect(lastCall()[1].body).toEqual({ reset: true });
  });
});
