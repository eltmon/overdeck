import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { callDashboard } = vi.hoisted(() => ({ callDashboard: vi.fn() }));
vi.mock('../dashboard-call.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../dashboard-call.js')>()),
  callDashboard,
}));

import { Command } from 'commander';

import { browserAgentHeaders } from '../../../lib/dashboard-client/agent-credential.js';
import { registerBrowserCommands } from '../browser.js';

// PAN-6047 WI-21: pan browser ports and pan browser open-url.

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

const run = async (...args: string[]) => {
  const program = new Command();
  program.exitOverride();
  registerBrowserCommands(program);
  await program.parseAsync(['node', 'pan', 'browser', ...args]);
};

const LISTING = {
  discovery: 'on',
  unreachable: [{ environmentId: 'env-fly', label: 'fly-box' }],
  servers: [
    {
      port: 5173,
      label: 'vite',
      url: 'http://localhost:5173/',
      labelUrl: 'http://vite.preview.localhost:3011/',
      status: 'running',
      owner: { kind: 'issue', issueId: 'PAN-1' },
      machine: null,
      processName: 'node',
    },
    {
      port: 3000,
      label: 'api',
      url: 'http://localhost:3000/',
      status: 'stopped',
      owner: { kind: 'conversation', name: 'fix-login' },
      machine: { environmentId: 'env-laptop', label: 'laptop' },
      processName: null,
    },
  ],
};

describe('pan browser ports and open-url (PAN-6047)', () => {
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

  it('ports --json prints the listing from GET /api/browser/dev-servers', async () => {
    callDashboard.mockResolvedValueOnce(json(200, LISTING));
    await run('ports', '--issue', 'pan-1', '--json');
    expect(callDashboard).toHaveBeenCalledWith('/api/browser/dev-servers?issue=pan-1', { method: 'GET' });
    expect(JSON.parse(logs[0]!)).toEqual(LISTING);
  });

  it('ports prints PORT MACHINE STATUS OWNER PROCESS URL columns and the machines that did not answer', async () => {
    callDashboard.mockResolvedValueOnce(json(200, LISTING));
    await run('ports');
    expect(callDashboard).toHaveBeenCalledWith('/api/browser/dev-servers', { method: 'GET' });
    const lines = logs[0]!.split('\n');
    expect(lines[0]).toMatch(/^PORT\s+MACHINE\s+STATUS\s+OWNER\s+PROCESS\s+URL$/);
    expect(lines[1]).toMatch(/^5173\s+this machine\s+running\s+PAN-1\s+node\s+http:\/\/vite\.preview\.localhost:3011\/$/);
    expect(lines[2]).toMatch(/^3000\s+laptop\s+stopped\s+fix-login\s+api\s+http:\/\/localhost:3000\/$/);
    expect(lines[3]).toBe('fly-box did not answer.');
  });

  it('ports refuses two filters at once', async () => {
    await run('ports', '--issue', 'PAN-1', '--all');
    expect(callDashboard).not.toHaveBeenCalled();
    expect(errors).toEqual(['Give at most one of --issue, --conversation and --all.']);
    expect(process.exitCode).toBe(1);
  });

  it('open-url posts a visible new tab and prints its id', async () => {
    callDashboard.mockResolvedValueOnce(json(201, { tabId: 'tab-9', url: 'https://example.test/' }));
    await run('open-url', 'https://example.test');
    expect(callDashboard).toHaveBeenCalledWith('/api/browser/agent/open', { method: 'POST', body: { url: 'https://example.test', reuse: false, show: true } });
    expect(logs).toEqual(['tab-9']);
  });

  it("an agent's dev-server call carries its identity header outside an isolated context", () => {
    expect(browserAgentHeaders('/api/browser/dev-servers?issue=PAN-1', { OVERDECK_AGENT_ID: 'agent-pan-1' })).toEqual({ 'x-overdeck-browser-agent': 'agent-pan-1' });
    expect(browserAgentHeaders('/api/browser/dev-servers/stop', { OVERDECK_AGENT_ID: 'agent-pan-1' })).toEqual({});
    expect(browserAgentHeaders('/api/browser/tabs', { OVERDECK_AGENT_ID: 'agent-pan-1' })).toEqual({});
  });

  it('open --port posts an environment-port target to the agent open route (WI-22)', async () => {
    callDashboard.mockResolvedValueOnce(json(201, { tabId: 'tab-3', url: 'http://localhost:5173/x', control: { owner: 'agent' } }));
    await run('open', '--port', '5173', '--path', '/x');
    expect(callDashboard).toHaveBeenCalledWith('/api/browser/agent/open', { method: 'POST', body: { target: { kind: 'environment-port', port: 5173, path: '/x' } } });
    callDashboard.mockClear();
    await run('open', 'https://example.test', '--port', '5173');
    expect(callDashboard).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });
});
