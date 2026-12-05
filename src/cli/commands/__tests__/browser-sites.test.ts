import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { callDashboard } = vi.hoisted(() => ({ callDashboard: vi.fn() }));
vi.mock('../dashboard-call.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../dashboard-call.js')>()),
  callDashboard,
}));

import { Command } from 'commander';

import { registerBrowserCommands } from '../browser.js';

// PAN-6044 WI-16: pan browser identity, sites, site, cert and permission (§5.14).

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

const run = async (...args: string[]) => {
  const program = new Command();
  program.exitOverride();
  registerBrowserCommands(program);
  await program.parseAsync(['node', 'pan', 'browser', ...args]);
};

const emptySites = { profileId: 'default', permissions: [], display: [], certificates: [] };
const tab = (extra: Record<string, unknown> = {}) => ({
  tabId: 't-1', owner: { kind: 'floating' }, navStatus: { _tag: 'Success', url: 'https://meet.test/', title: 'Meet' },
  lifecycle: { _tag: 'Live' }, hidden: false, ...extra,
});

describe('pan browser site verbs (PAN-6044)', () => {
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

  it('identity reads the mode with no argument and writes it with one', async () => {
    callDashboard.mockResolvedValueOnce(json(200, { defaultProfileId: 'default', scope: 'shared', identity: 'standard' }));
    await run('identity');
    expect(callDashboard).toHaveBeenLastCalledWith('/api/browser/settings', { method: 'GET' });
    callDashboard.mockResolvedValueOnce(json(200, { defaultProfileId: 'default', scope: 'shared', identity: 'chrome' }));
    await run('identity', 'chrome');
    expect(callDashboard).toHaveBeenLastCalledWith('/api/browser/settings', { method: 'PUT', body: { identity: 'chrome' } });
    expect(logs).toEqual(['Browser identity: Standard (standard)', 'Browser identity: Chrome-compatible. Takes effect for new tabs.']);
    await run('identity', 'firefox');
    expect(callDashboard).toHaveBeenCalledTimes(2);
    expect(process.exitCode).toBe(1);
  });

  it('sites lists a profile\'s settings', async () => {
    callDashboard.mockResolvedValue(
      json(200, {
        profileId: 'p-1',
        permissions: [{ origin: 'https://meet.test', permission: 'camera', decision: 'allow', updatedAt: 't' }],
        display: [{ site: 'localhost:6006', zoomPercent: 125, appearance: null, updatedAt: 't' }],
        certificates: [],
      }),
    );
    await run('sites', '--profile', 'p-1');
    expect(callDashboard).toHaveBeenCalledWith('/api/browser/sites?profile=p-1', { method: 'GET' });
    expect(logs).toEqual([
      'Site settings of profile p-1',
      'Permissions:',
      '  https://meet.test  camera  allow',
      'Zoom and appearance:',
      '  localhost:6006  zoom 125%  appearance default',
      'Trusted certificates:',
      '  No certificate is trusted.',
    ]);
  });

  it('site permission, zoom and appearance send their display and permission writes', async () => {
    callDashboard.mockImplementation(async () => json(200, emptySites));
    await run('site', 'permission', 'https://meet.test', 'camera', 'ask', '--profile', 'p-1');
    expect(callDashboard).toHaveBeenLastCalledWith('/api/browser/sites/permissions', {
      method: 'PUT',
      body: { profileId: 'p-1', origin: 'https://meet.test', permission: 'camera', decision: 'ask' },
    });
    await run('site', 'zoom', 'localhost:6006', 'reset');
    expect(callDashboard).toHaveBeenLastCalledWith('/api/browser/sites/display', {
      method: 'PUT',
      body: { profileId: 'default', site: 'localhost:6006', zoomPercent: null },
    });
    await run('site', 'zoom', 'localhost:6006', '125%');
    expect(callDashboard).toHaveBeenLastCalledWith('/api/browser/sites/display', {
      method: 'PUT',
      body: { profileId: 'default', site: 'localhost:6006', zoomPercent: 125 },
    });
    await run('site', 'appearance', 'a.test', 'dark');
    expect(callDashboard).toHaveBeenLastCalledWith('/api/browser/sites/display', {
      method: 'PUT',
      body: { profileId: 'default', site: 'a.test', appearance: 'dark' },
    });
    await run('site', 'appearance', 'a.test', 'reset');
    expect(callDashboard).toHaveBeenLastCalledWith('/api/browser/sites/display', {
      method: 'PUT',
      body: { profileId: 'default', site: 'a.test', appearance: null },
    });
  });

  it('cert forget calls its route', async () => {
    callDashboard.mockResolvedValueOnce(json(200, { reloadedTabs: 2 }));
    await run('cert', 'forget', 'c-1');
    expect(callDashboard).toHaveBeenLastCalledWith('/api/browser/sites/certificates/c-1', { method: 'DELETE' });
    expect(logs[0]).toBe('Forgot the certificate; 2 open tabs will load again.');
  });

  it('cert trust shows the certificate, then sends the origin and fingerprint the operator saw', async () => {
    const failure = {
      url: 'https://staging.test:8443/', origin: 'https://staging.test:8443', error: 'ERR_CERT_AUTHORITY_INVALID', code: -202,
      trustable: true, reason: null, issuer: 'Internal CA', subject: 'staging.test', validFrom: null, validTo: '2027-01-01T00:00:00.000Z',
      fingerprint256: 'ab'.repeat(32), spki256: 'A'.repeat(43) + '=',
    };
    callDashboard.mockResolvedValueOnce(json(200, tab({ certificateError: failure })));
    callDashboard.mockResolvedValueOnce(json(200, tab()));
    await run('cert', 'trust', 't-1');
    expect(callDashboard).toHaveBeenNthCalledWith(1, '/api/browser/tabs/t-1', { method: 'GET' });
    expect(callDashboard).toHaveBeenNthCalledWith(2, '/api/browser/tabs/t-1/certificate/trust', {
      method: 'POST',
      body: { origin: 'https://staging.test:8443', fingerprint256: 'ab'.repeat(32) },
    });
    expect(logs.slice(0, 4)).toEqual([
      "Trusting https://staging.test:8443 (ERR_CERT_AUTHORITY_INVALID) for this tab's profile:",
      '  issuer Internal CA, subject staging.test, valid until 2027-01-01T00:00:00.000Z',
      `  SHA-256 ${'ab'.repeat(32)}`,
      `  public key (SPKI) ${'A'.repeat(43)}=`,
    ]);
  });

  it('cert trust refuses a tab without a trustable failure', async () => {
    callDashboard.mockResolvedValueOnce(json(200, tab()));
    await run('cert', 'trust', 't-1');
    expect(errors).toEqual(['Tab t-1 has no certificate failure to trust.']);
    expect(process.exitCode).toBe(1);
    expect(callDashboard).toHaveBeenCalledTimes(1);
  });

  it('permission reads the pending request id, then answers it', async () => {
    callDashboard.mockResolvedValueOnce(
      json(200, tab({ permissionRequest: { requestId: 'r-9', origin: 'https://meet.test', permission: 'camera', requestedAt: 't', platformNote: null } })),
    );
    callDashboard.mockResolvedValueOnce(json(200, tab()));
    await run('permission', 't-1', 'allow', '--remember');
    expect(callDashboard).toHaveBeenNthCalledWith(1, '/api/browser/tabs/t-1', { method: 'GET' });
    expect(callDashboard).toHaveBeenNthCalledWith(2, '/api/browser/tabs/t-1/permission', {
      method: 'POST',
      body: { requestId: 'r-9', decision: 'allow', remember: true },
    });
    expect(logs).toEqual(['https://meet.test: camera allowed.']);
  });

  it('permission says when no request is waiting and exits 1', async () => {
    callDashboard.mockResolvedValueOnce(json(200, tab()));
    await run('permission', 't-1', 'allow');
    expect(errors).toEqual(['No permission request is waiting on tab t-1.']);
    expect(process.exitCode).toBe(1);
    expect(callDashboard).toHaveBeenCalledTimes(1);
  });

  it('a failing route prints its message and exits 1', async () => {
    callDashboard.mockResolvedValue(json(409, { error: 'certificate_not_trustable', message: 'This tab has no certificate failure Overdeck can trust.' }));
    await run('cert', 'forget', 'c-1');
    expect(errors).toEqual(['This tab has no certificate failure Overdeck can trust.']);
    expect(process.exitCode).toBe(1);
  });
});
