import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { callDashboard } = vi.hoisted(() => ({ callDashboard: vi.fn() }));
vi.mock('../dashboard-call.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../dashboard-call.js')>()),
  callDashboard,
}));

import { Command } from 'commander';

import { registerBrowserCommands } from '../browser.js';

// PAN-6044 WI-15: pan browser profiles, profile <verb>, open --profile and reopen (§5.14).

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

const run = async (...args: string[]) => {
  const program = new Command();
  program.exitOverride();
  registerBrowserCommands(program);
  await program.parseAsync(['node', 'pan', 'browser', ...args]);
};

const profile = (overrides: Record<string, unknown> = {}) => ({
  id: 'p-0a1b2c3d', name: 'Work', kind: 'persistent', builtIn: false, source: null, owner: null,
  bindings: [], cookies: 3, openTabs: 1, createdAt: '2026-12-05T00:00:00.000Z', ...overrides,
});

const tab = { tabId: 't-2', owner: { kind: 'floating' }, navStatus: { _tag: 'Success', url: 'https://a.test/', title: 'A' }, lifecycle: { _tag: 'Live' }, hidden: false };

describe('pan browser profile verbs (PAN-6044)', () => {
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

  it('profiles lists every profile and marks the default', async () => {
    callDashboard.mockResolvedValue(
      json(200, {
        profiles: [
          profile({ id: 'default', name: 'Default', builtIn: true, cookies: null, openTabs: 0 }),
          profile({ kind: 'imported', source: { browserFamily: 'chrome', profileName: 'Profile 1', importedAt: 'x' }, bindings: [{ kind: 'issue', issueId: 'PAN-1' }] }),
        ],
        defaultProfileId: 'default',
        scope: 'workspace',
        identity: 'standard',
        limits: { maxProfiles: 24, nameMaxLength: 48 },
      }),
    );
    await run('profiles');
    expect(callDashboard).toHaveBeenCalledWith('/api/browser/profiles', { method: 'GET' });
    expect(logs).toEqual([
      '* default  Default  persistent  cookies —  tabs 0',
      '  p-0a1b2c3d  Work  imported from chrome (Profile 1)  cookies 3  tabs 1  used by issue:PAN-1',
      'New tabs use: One per workspace; * marks the default profile.',
    ]);
  });

  it('create sends the name and the binding', async () => {
    callDashboard.mockResolvedValue(json(201, profile()));
    await run('profile', 'create', 'Work', '--issue', 'pan-1');
    expect(callDashboard).toHaveBeenCalledWith('/api/browser/profiles', {
      method: 'POST',
      body: { name: 'Work', bindTo: { kind: 'issue', issueId: 'PAN-1' } },
    });
    expect(logs).toEqual(['Created profile p-0a1b2c3d (Work).']);
  });

  it('create refuses two bindings', async () => {
    await run('profile', 'create', 'Work', '--issue', 'PAN-1', '--project', 'overdeck');
    expect(callDashboard).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it('rename, delete and clear call their routes', async () => {
    callDashboard.mockResolvedValueOnce(json(200, profile({ name: 'Personal' })));
    await run('profile', 'rename', 'p-0a1b2c3d', 'Personal');
    expect(callDashboard).toHaveBeenLastCalledWith('/api/browser/profiles/p-0a1b2c3d', { method: 'PATCH', body: { name: 'Personal' } });

    callDashboard.mockResolvedValueOnce(json(200, { closedTabs: 2 }));
    await run('profile', 'delete', 'p-0a1b2c3d');
    expect(callDashboard).toHaveBeenLastCalledWith('/api/browser/profiles/p-0a1b2c3d', { method: 'DELETE' });

    callDashboard.mockResolvedValueOnce(json(200, { removed: 4, reloadedTabs: 0 }));
    await run('profile', 'clear', 'p-0a1b2c3d', '--google');
    expect(callDashboard).toHaveBeenLastCalledWith('/api/browser/profiles/p-0a1b2c3d/clear-cookies', {
      method: 'POST',
      body: { scope: 'google' },
    });
    expect(logs).toEqual(['Renamed p-0a1b2c3d to Personal.', 'Deleted p-0a1b2c3d; closed 2 tabs.', 'Cleared 4 Google cookies from p-0a1b2c3d.']);
  });

  it('default and scope write the settings', async () => {
    callDashboard.mockResolvedValueOnce(json(200, { defaultProfileId: 'p-0a1b2c3d', scope: 'shared', identity: 'standard' }));
    await run('profile', 'default', 'p-0a1b2c3d');
    expect(callDashboard).toHaveBeenLastCalledWith('/api/browser/settings', { method: 'PUT', body: { defaultProfileId: 'p-0a1b2c3d' } });
    callDashboard.mockResolvedValueOnce(json(200, { defaultProfileId: 'default', scope: 'project', identity: 'standard' }));
    await run('profile', 'scope', 'project');
    expect(callDashboard).toHaveBeenLastCalledWith('/api/browser/settings', { method: 'PUT', body: { scope: 'project' } });
    expect(logs.at(-1)).toBe('New tabs use: One per project.');
    await run('profile', 'scope', 'galaxy');
    expect(callDashboard).toHaveBeenCalledTimes(2);
    expect(process.exitCode).toBe(1);
  });

  it("use writes a binding, and 'inherit' sends profileId null", async () => {
    callDashboard.mockImplementation(async () => json(200, { ok: true }));
    await run('profile', 'use', 'project:overdeck', 'p-0a1b2c3d');
    expect(callDashboard).toHaveBeenLastCalledWith('/api/browser/profile-bindings', {
      method: 'PUT',
      body: { scope: { kind: 'project', projectKey: 'overdeck' }, profileId: 'p-0a1b2c3d' },
    });
    await run('profile', 'use', 'issue:PAN-1', 'inherit');
    expect(callDashboard).toHaveBeenLastCalledWith('/api/browser/profile-bindings', {
      method: 'PUT',
      body: { scope: { kind: 'issue', issueId: 'PAN-1' }, profileId: null },
    });
    expect(logs).toEqual(['New tabs in project:overdeck use p-0a1b2c3d.', 'New tabs in issue:PAN-1 follow the profile rules again.']);
    await run('profile', 'use', 'team:x', 'p-1');
    expect(process.exitCode).toBe(1);
  });

  it('open --profile and reopen --profile send the profile id', async () => {
    callDashboard.mockImplementation(async () => json(201, tab));
    await run('open', 'https://a.test', '--profile', 'incognito');
    expect(callDashboard).toHaveBeenLastCalledWith('/api/browser/tabs', {
      method: 'POST',
      body: { owner: { kind: 'floating' }, url: 'https://a.test', profileId: 'incognito' },
    });
    await run('reopen', 't-1', '--profile', 'p-0a1b2c3d');
    expect(callDashboard).toHaveBeenLastCalledWith('/api/browser/tabs/t-1/reopen', { method: 'POST', body: { profileId: 'p-0a1b2c3d' } });
  });

  it('a failing route prints its message and exits 1', async () => {
    callDashboard.mockResolvedValue(
      json(409, { error: 'profile_limit_reached', message: 'You have 24 profiles, the most a browser keeps. Delete one first.' }),
    );
    await run('profile', 'create', 'One more');
    expect(errors).toEqual(['You have 24 profiles, the most a browser keeps. Delete one first.']);
    expect(process.exitCode).toBe(1);
  });

  it('a read-only profile answer prints its message and exits 1', async () => {
    callDashboard.mockResolvedValue(
      json(409, { error: 'profile_read_only', message: 'The profile "default" is managed by Overdeck and cannot be changed here.' }),
    );
    await run('profile', 'rename', 'default', 'Mine');
    expect(errors).toEqual(['The profile "default" is managed by Overdeck and cannot be changed here.']);
    expect(process.exitCode).toBe(1);
  });
});
