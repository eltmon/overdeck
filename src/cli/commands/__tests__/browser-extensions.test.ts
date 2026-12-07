import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { callDashboard } = vi.hoisted(() => ({ callDashboard: vi.fn() }));
vi.mock('../dashboard-call.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../dashboard-call.js')>()),
  callDashboard,
}));

import { Command } from 'commander';

import { registerBrowserCommands } from '../browser.js';
import { extensionCliDeps, PEOPLE_ONLY_MESSAGE } from '../browser-extensions.js';

// PAN-6048 WI-19: pan browser extensions (operator) and pan browser extension (agent).

const A = 'cjpalhdlnbpafiamejdnhcphjbkeiagm';
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const PREVIEW = {
  previewId: 'pv-1',
  id: A,
  name: 'Probe',
  version: '1.0',
  iconDataUrl: null,
  warnings: ['Read your browsing history'],
  hostAccess: ['All sites'],
  unsupported: [],
  source: 'webstore',
};

const run = async (...args: string[]) => {
  const program = new Command();
  program.exitOverride();
  registerBrowserCommands(program);
  await program.parseAsync(['node', 'pan', 'browser', ...args]);
};

const requests = () => callDashboard.mock.calls.map(([path, init]) => `${(init as { method: string }).method} ${path as string}`);

describe('pan browser extensions (PAN-6048)', () => {
  let logs: string[];
  let errors: string[];
  const originalAgent = process.env.OVERDECK_AGENT_ID;
  const originalAsk = extensionCliDeps.ask;

  beforeEach(() => {
    callDashboard.mockReset();
    delete process.env.OVERDECK_AGENT_ID;
    process.exitCode = undefined;
    logs = [];
    errors = [];
    vi.spyOn(console, 'log').mockImplementation((line: string) => void logs.push(line));
    vi.spyOn(console, 'error').mockImplementation((line: string) => void errors.push(line));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    extensionCliDeps.ask = originalAsk;
    process.exitCode = undefined;
    if (originalAgent === undefined) delete process.env.OVERDECK_AGENT_ID;
    else process.env.OVERDECK_AGENT_ID = originalAgent;
  });

  it('prints the preview, asks, and sends no install when the answer is no', async () => {
    const asked: string[] = [];
    extensionCliDeps.ask = async (question) => {
      asked.push(question);
      return false;
    };
    callDashboard.mockResolvedValueOnce(json(200, PREVIEW));
    await run('extensions', 'install', A);
    expect(logs).toContain('  Read your browsing history');
    expect(logs).toContain('Site access: All sites');
    expect(asked).toEqual(['Add "Probe"? [y/N] ']);
    expect(requests()).toEqual(['POST /api/browser/extensions/preview']);
    expect(callDashboard.mock.calls[0]?.[1]).toMatchObject({ body: { webstore: A } });
  });

  it('installs into the chosen profile with --yes', async () => {
    callDashboard.mockResolvedValueOnce(json(200, PREVIEW)).mockResolvedValueOnce(json(201, { id: A, name: 'Probe' }));
    await run('extensions', 'install', A, '--profile', 'p-0a1b2c3d', '--yes');
    expect(requests()).toEqual(['POST /api/browser/extensions/preview', 'POST /api/browser/extensions']);
    expect(callDashboard.mock.calls[1]?.[1]).toMatchObject({ body: { previewId: 'pv-1', profileId: 'p-0a1b2c3d' } });
    expect(logs.at(-1)).toBe('Added Probe and turned it on in profile p-0a1b2c3d.');
  });

  it('refuses installs and approvals for an agent without sending anything', async () => {
    process.env.OVERDECK_AGENT_ID = 'agent-pan-1';
    await run('extensions', 'install', A, '--yes');
    expect(errors).toEqual([PEOPLE_ONLY_MESSAGE]);
    expect(PEOPLE_ONLY_MESSAGE).toBe('Extension installs and approvals are for people. Run this from your own terminal.');
    expect(process.exitCode).toBe(1);
    for (const args of [['extensions', 'load', '/tmp/x', '--yes'], ['extensions', 'enable', A, '--profile', 'default'], ['extensions', 'on'], ['extensions', 'update'], ['extensions', 'reload', A, '--from-folder']]) {
      await run(...args);
    }
    expect(callDashboard).not.toHaveBeenCalled();
  });

  it('lets an agent turn one off, reload it without --from-folder, and use the agent verbs', async () => {
    process.env.OVERDECK_AGENT_ID = 'agent-pan-1';
    callDashboard
      .mockResolvedValueOnce(json(200, { id: A, name: 'Probe' }))
      .mockResolvedValueOnce(json(200, { reloaded: A }))
      .mockResolvedValueOnce(json(200, { profileId: 'default', extensions: [{ id: A, name: 'Probe', version: '1.0', source: 'webstore', enabled: true }] }));
    await run('extensions', 'disable', A, '--profile', 'default');
    await run('extension', 'reload', A);
    await run('extension', 'list');
    expect(requests()).toEqual([
      `PUT /api/browser/extensions/${A}/profiles/default`,
      `POST /api/browser/agent/extensions/${A}/reload`,
      'GET /api/browser/agent/extensions',
    ]);
    expect(logs.at(-1)).toBe(`${A}  Probe 1.0  webstore`);
  });

  it('removes after asking with the data warning, and turns the switch off', async () => {
    const asked: string[] = [];
    extensionCliDeps.ask = async (question) => {
      asked.push(question);
      return true;
    };
    callDashboard
      .mockResolvedValueOnce(json(200, { status: { enabled: true, policy: { locked: false, message: null }, partitions: [] }, extensions: [{ id: A, name: 'Probe' }] }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(json(200, { enabled: false }));
    await run('extensions', 'remove', A);
    await run('extensions', 'off');
    expect(asked).toEqual(['Remove "Probe"? Its data in every profile is deleted. [y/N] ']);
    expect(requests()).toEqual(['GET /api/browser/extensions', `DELETE /api/browser/extensions/${A}`, 'PUT /api/browser/extensions/settings']);
  });
});
