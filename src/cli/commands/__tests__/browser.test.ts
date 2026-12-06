import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { callDashboard } = vi.hoisted(() => ({ callDashboard: vi.fn() }));
vi.mock('../dashboard-call.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../dashboard-call.js')>()),
  callDashboard,
}));

import { Command } from 'commander';

import { browserOpenCommand, browserStatusCommand, browserTabsCommand, registerBrowserCommands } from '../browser.js';
import { DashboardUnreachableError } from '../dashboard-call.js';

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

describe('pan browser status (PAN-6037)', () => {
  let errors: string[];
  let logs: string[];

  beforeEach(() => {
    callDashboard.mockReset();
    errors = [];
    logs = [];
    vi.spyOn(console, 'error').mockImplementation((line: string) => void errors.push(line));
    vi.spyOn(console, 'log').mockImplementation((line: string) => void logs.push(line));
    process.exitCode = undefined;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  it('prints an engine failure with a Fix line and exits 1', async () => {
    callDashboard.mockResolvedValue(
      json(503, {
        error: 'browser_unavailable',
        reason: 'engine_not_installed',
        message: "Overdeck's browser engine (Chromium) is not installed. Run `pan browser setup` to download it.",
        fixCommand: 'pan browser setup',
      }),
    );
    await browserStatusCommand({});
    expect(callDashboard).toHaveBeenCalledWith('/api/browser/status', { method: 'GET' });
    expect(errors).toEqual([
      "Overdeck's browser engine (Chromium) is not installed. Run `pan browser setup` to download it.",
      'Fix: pan browser setup',
    ]);
    expect(process.exitCode).toBe(1);
  });

  it('prints a status whose engine cannot start the same way', async () => {
    callDashboard.mockResolvedValue(
      json(200, {
        serverEpoch: 'e',
        engine: { ok: false, reason: 'sandbox_blocked', message: 'Blocked.', fixCommand: 'sudo pan browser setup' },
        warnings: [],
        tabs: { total: 0, live: 0, maxTabs: 32 },
        memorySaver: { enabled: true, idleHours: 4 },
      }),
    );
    await browserStatusCommand({});
    expect(errors).toEqual(['Blocked.', 'Fix: sudo pan browser setup']);
    expect(process.exitCode).toBe(1);
  });

  it('prints a running engine', async () => {
    callDashboard.mockResolvedValue(
      json(200, {
        serverEpoch: 'e',
        engine: { ok: true, provider: 'bundled', executablePath: '/c/chrome', version: '153.0.8010.12', running: true, sandbox: true },
        warnings: ['no_fonts'],
        tabs: { total: 3, live: 1, maxTabs: 32 },
        memorySaver: { enabled: true, idleHours: 4 },
      }),
    );
    await browserStatusCommand({});
    expect(logs[0]).toBe('Engine: bundled Chromium 153.0.8010.12, running, sandbox on');
    expect(logs).toContain('Tabs: 3 (1 live), at most 32');
    expect(logs.at(-1)).toContain('no system fonts');
    expect(process.exitCode).toBeUndefined();
  });

  it('tells the operator to start the dashboard when it is not running', async () => {
    callDashboard.mockRejectedValue(new DashboardUnreachableError('ECONNREFUSED'));
    await browserStatusCommand({});
    expect(errors).toEqual(['The dashboard is not running. Start it with `pan up`.']);
    expect(process.exitCode).toBe(1);
  });
});

describe('pan browser tab verbs (PAN-6037)', () => {
  let errors: string[];
  let logs: string[];
  const tab = {
    tabId: 't-1',
    owner: { kind: 'issue', issueId: 'PAN-1' },
    navStatus: { _tag: 'Loading', url: 'https://x/', title: '' },
    lifecycle: { _tag: 'Live' },
    hidden: false,
  };

  beforeEach(() => {
    callDashboard.mockReset();
    errors = [];
    logs = [];
    vi.spyOn(console, 'error').mockImplementation((line: string) => void errors.push(line));
    vi.spyOn(console, 'log').mockImplementation((line: string) => void logs.push(line));
    process.exitCode = undefined;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  it('opens a tab for an issue', async () => {
    callDashboard.mockResolvedValue(json(201, tab));
    await browserOpenCommand('https://x', { issue: 'PAN-1' });
    expect(callDashboard).toHaveBeenCalledWith('/api/browser/tabs', {
      method: 'POST',
      body: { owner: { kind: 'issue', issueId: 'PAN-1' }, url: 'https://x' },
    });
    expect(logs).toEqual(['t-1  Live  issue PAN-1  https://x/']);
  });

  it('prints a Fix line and exits 1 when the engine cannot start', async () => {
    callDashboard.mockResolvedValue(
      json(503, { error: 'browser_unavailable', reason: 'missing_libraries', message: 'Missing libnss3.', fixCommand: 'sudo pan browser setup' }),
    );
    await browserOpenCommand(undefined, {});
    expect(callDashboard.mock.calls[0]![1]).toEqual({ method: 'POST', body: { owner: { kind: 'floating' } } });
    expect(errors).toEqual(['Missing libnss3.', 'Fix: sudo pan browser setup']);
    expect(process.exitCode).toBe(1);
  });

  it('lists tabs with owner and hidden filters', async () => {
    callDashboard.mockResolvedValue(json(200, { serverEpoch: 'e', revision: 1, tabs: [tab] }));
    await browserTabsCommand({ conversation: 'conv-a', all: true });
    expect(callDashboard).toHaveBeenCalledWith('/api/browser/tabs?conversation=conv-a&hidden=1', { method: 'GET' });
    expect(logs).toEqual(['t-1  Live  issue PAN-1  https://x/']);
  });

  it('refuses two owners', async () => {
    await browserOpenCommand(undefined, { issue: 'PAN-1', conversation: 'c' });
    expect(callDashboard).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it('maps back, forward, reload --hard and load to their routes', async () => {
    const program = new Command();
    program.exitOverride();
    registerBrowserCommands(program);
    callDashboard.mockImplementation(async () => json(200, tab));
    for (const argv of [
      ['browser', 'back', 't-1'],
      ['browser', 'forward', 't-1'],
      ['browser', 'reload', 't-1', '--hard'],
      ['browser', 'load', 't-1', '--force'],
      ['browser', 'navigate', 't-1', 'example.com'],
    ]) {
      await program.parseAsync(argv, { from: 'user' });
    }
    expect(callDashboard.mock.calls.map(([path, init]) => [path, (init as { body?: unknown }).body])).toEqual([
      ['/api/browser/tabs/t-1/history', { delta: -1 }],
      ['/api/browser/tabs/t-1/history', { delta: 1 }],
      ['/api/browser/tabs/t-1/reload', { ignoreCache: true }],
      ['/api/browser/tabs/t-1/load', { force: true }],
      ['/api/browser/tabs/t-1/navigate', { url: 'example.com' }],
    ]);
  });

  it('registers the P1 host verbs first, then the PAN-6042 agent and PAN-6044 profile verbs, with no duplicate names', () => {
    const program = new Command();
    registerBrowserCommands(program);
    const browser = program.commands.find((command) => command.name() === 'browser')!;
    const names = browser.commands.map((command) => command.name());
    expect(names.slice(0, 10)).toEqual(['setup', 'status', 'tabs', 'open', 'close', 'navigate', 'reload', 'back', 'forward', 'load']);
    expect(names).toEqual(expect.arrayContaining(['profiles', 'profile', 'reopen', 'identity', 'sites', 'site', 'cert', 'permission']));
    expect(names).toEqual(expect.arrayContaining(['goto', 'snapshot', 'click', 'fill', 'tab', 'agent-access']));
    expect(new Set(names).size).toBe(names.length);
  });
});

