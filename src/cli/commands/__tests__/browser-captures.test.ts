import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { callDashboard } = vi.hoisted(() => ({ callDashboard: vi.fn() }));
vi.mock('../dashboard-call.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../dashboard-call.js')>()),
  callDashboard,
}));

import { Command } from 'commander';

import { registerBrowserCommands } from '../browser.js';

// PAN-6052 (P16) WI-A10: pan browser captures.

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

const run = async (...args: string[]) => {
  const program = new Command();
  program.exitOverride();
  registerBrowserCommands(program);
  await program.parseAsync(['node', 'pan', 'browser', ...args]);
};

const list = {
  captures: [
    {
      name: 'browser-recording-localhost-5173-20261206T101500Z-0a1b2c3d.webm',
      kind: 'recording',
      path: '/home/ada/.overdeck/browser/captures/browser-recording-localhost-5173-20261206T101500Z-0a1b2c3d.webm',
      mimeType: 'video/webm',
      sizeBytes: 3 * 1024 * 1024,
      createdAt: '2026-12-06T10:15:00.000Z',
      pageUrl: null,
    },
  ],
  count: 1,
  totalBytes: 3 * 1024 * 1024,
  directory: '/home/ada/.overdeck/browser/captures',
};

describe('pan browser captures (PAN-6052)', () => {
  let logs: string[];
  let errors: string[];

  beforeEach(() => {
    callDashboard.mockReset();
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

  it('prints one line per capture with its kind, size and date', async () => {
    callDashboard.mockResolvedValueOnce(json(200, list));
    await run('captures');
    expect(callDashboard).toHaveBeenCalledWith('/api/browser/captures', { method: 'GET' });
    expect(logs[0]).toMatch(/^browser-recording-localhost-5173-20261206T101500Z-0a1b2c3d\.webm {2}recording {2}3\.0 MiB {2}\S/);
    expect(logs[1]).toBe('1 capture, 3.0 MiB, in /home/ada/.overdeck/browser/captures');
  });

  it('prints the list the route returns with --json', async () => {
    callDashboard.mockResolvedValueOnce(json(200, list));
    await run('captures', '--json');
    expect(JSON.parse(logs.join('\n'))).toEqual(list);
  });

  it('posts prune and prints how many were removed', async () => {
    callDashboard.mockResolvedValueOnce(json(200, { removed: 3 }));
    await run('captures', '--prune');
    expect(callDashboard).toHaveBeenCalledWith('/api/browser/captures/prune', { method: 'POST', body: {} });
    expect(logs).toEqual(['Removed 3 captures.']);
  });

  it('prints the route message and exits 1 on a failure', async () => {
    callDashboard.mockResolvedValueOnce(json(503, { error: 'dashboard session token not configured' }));
    await run('captures');
    expect(errors).toEqual(['dashboard session token not configured']);
    expect(process.exitCode).toBe(1);
  });
});
