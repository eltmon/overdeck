import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { callDashboard } = vi.hoisted(() => ({ callDashboard: vi.fn() }));
vi.mock('../dashboard-call.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../dashboard-call.js')>()),
  callDashboard,
}));

import { browserStatusCommand } from '../browser.js';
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
