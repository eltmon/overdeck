import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockLoadConfigNoMigration, mockLoadConfigSync } = vi.hoisted(() => ({ mockLoadConfigNoMigration: vi.fn(), mockLoadConfigSync: vi.fn() }));

vi.mock('../../../../src/lib/config-yaml.js', () => ({
  loadConfigNoMigration: mockLoadConfigNoMigration,
  loadConfigSync: mockLoadConfigSync,
}));

import { TrackerAuthError } from '../../../../src/lib/tracker/interface.js';
import { type JiraBindings, jiraBindingsPath, markDisconnected, selectBinding } from '../../../../src/lib/tracker/jira-bindings.js';
import { isCloudJiraSite, jiraCredentialFix, jiraSiteOf, resolveJiraCredentials, selectJiraCredentials } from '../../../../src/lib/tracker/jira-config.js';

// Built at runtime so push protection never sees a token-shaped literal (NFR-3).
const fakeToken = ['fake', 'jira', 'token'].join('-');

function withTrackerKeys(trackerKeys: Record<string, string | undefined>): void {
  mockLoadConfigNoMigration.mockResolvedValue({ config: { trackerKeys } });
}

let home = '';
beforeEach(async () => {
  mockLoadConfigNoMigration.mockReset();
  home = await mkdtemp(join(tmpdir(), 'overdeck-jira-config-'));
  vi.stubEnv('OVERDECK_HOME', home);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

describe('resolveJiraCredentials', () => {
  it('prefers the project jira.site over the Settings site URL', async () => {
    withTrackerKeys({ jira: fakeToken, jiraEmail: 'dev@example.com', jiraBaseUrl: 'https://global.atlassian.net' });
    await expect(resolveJiraCredentials({ jira: { site: 'https://acme.atlassian.net' } })).resolves.toEqual({
      token: fakeToken,
      email: 'dev@example.com',
      site: 'https://acme.atlassian.net',
    });
  });

  it('falls back to the Settings site URL when the project has no site', async () => {
    withTrackerKeys({ jira: fakeToken, jiraEmail: 'dev@example.com', jiraBaseUrl: 'https://global.atlassian.net' });
    await expect(resolveJiraCredentials({})).resolves.toMatchObject({ site: 'https://global.atlassian.net' });
  });

  it('returns null with no token', async () => {
    withTrackerKeys({ jiraEmail: 'dev@example.com', jiraBaseUrl: 'https://acme.atlassian.net' });
    await expect(resolveJiraCredentials({})).resolves.toBeNull();
  });

  it('returns null with no site', async () => {
    withTrackerKeys({ jira: fakeToken, jiraEmail: 'dev@example.com' });
    await expect(resolveJiraCredentials({})).resolves.toBeNull();
  });

  it('returns null for an .atlassian.net site with no email', async () => {
    withTrackerKeys({ jira: fakeToken });
    await expect(resolveJiraCredentials({ jira: { site: 'https://acme.atlassian.net' } })).resolves.toBeNull();
  });

  it('accepts a Data Center site with no email', async () => {
    withTrackerKeys({ jira: fakeToken });
    await expect(resolveJiraCredentials({ jira: { site: 'https://jira.example.com' } })).resolves.toEqual({
      token: fakeToken,
      site: 'https://jira.example.com',
    });
  });
});

describe('selectJiraCredentials (PAN-6924)', () => {
  const A = 'https://a.atlassian.net';
  const B = 'https://b.atlassian.net';
  const DC = 'https://jira.example.com';
  const grant = (fill: string) => ({ cloudId: `cloud-${fill}`, workspaceId: fill.repeat(64) });
  const bindings = (over: Partial<JiraBindings> = {}): JiraBindings =>
    ({ version: 1, defaultSite: A, sites: { [A]: { state: 'selected', ...grant('1'), deviceId: 'd' } }, ...over });
  const keys = { token: fakeToken, email: 'dev@example.com' };
  const select = (over: Partial<Parameters<typeof selectJiraCredentials>[0]>) =>
    selectJiraCredentials({ site: undefined, deployment: undefined, keys, bindings: bindings(), ...over });

  it('uses the grant of a connected site, in any spelling of its URL, with or without a token', () => {
    for (const site of [A, `${A}/`, 'https://A.Atlassian.NET']) {
      expect(select({ site, keys: {} })).toEqual({ kind: 'oauth', site, ...grant('1') });
      expect(select({ site })).toMatchObject({ kind: 'oauth' });
    }
  });

  it('uses the connected default only when no site is named anywhere', () => {
    expect(select({ keys: {} })).toEqual({ kind: 'oauth', site: A, ...grant('1') });
    expect(select({ site: B })).toEqual({ ...keys, site: B });
    expect(select({ bindings: bindings({ defaultSite: null }) })).toBeNull();
  });

  it('a disconnected site throws even with a token configured, and never uses another site', () => {
    const disconnected = bindings({ sites: { [A]: { state: 'disconnected' }, [B]: { state: 'selected', ...grant('2'), deviceId: 'd' } } });
    expect(() => select({ site: A, bindings: disconnected })).toThrow(TrackerAuthError);
    expect(() => select({ site: A, bindings: disconnected })).toThrow('https://a.atlassian.net is disconnected from Jira. Reconnect Jira, or save an API token, under Settings → Tracker Keys → Connect Jira.');
    expect(select({ site: B, bindings: disconnected })).toMatchObject({ kind: 'oauth', workspaceId: '2'.repeat(64) });
  });

  it('a site with no binding keeps its token path beside a connected site', () => {
    expect(select({ site: B })).toEqual({ token: fakeToken, email: 'dev@example.com', site: B });
    expect(select({ site: DC, keys: { token: fakeToken } })).toEqual({ token: fakeToken, site: DC });
    expect(select({ site: B, keys: {} })).toBeNull();
  });

  it('an explicit datacenter deployment always uses the token', () => {
    expect(select({ site: A, deployment: 'datacenter' })).toEqual({ ...keys, site: A });
    expect(select({ site: A, deployment: 'cloud' })).toMatchObject({ kind: 'oauth' });
  });

  it('resolveJiraCredentials reads the saved bindings', async () => {
    withTrackerKeys({ jira: fakeToken, jiraEmail: 'dev@example.com', jiraBaseUrl: B });
    await selectBinding(A, { ...grant('1'), deviceId: 'd' }, null);
    await expect(resolveJiraCredentials({ jira: { site: A } })).resolves.toMatchObject({ kind: 'oauth', site: A });
    await expect(resolveJiraCredentials({})).resolves.toEqual({ ...keys, site: B });
    await markDisconnected('1'.repeat(64));
    await expect(resolveJiraCredentials({ jira: { site: A } })).rejects.toBeInstanceOf(TrackerAuthError);
  });
});

describe('isCloudJiraSite', () => {
  it('recognises atlassian.net hosts only', () => {
    expect(isCloudJiraSite('https://acme.atlassian.net')).toBe(true);
    expect(isCloudJiraSite('https://jira.example.com')).toBe(false);
    expect(isCloudJiraSite('not a url')).toBe(false);
  });
});

describe('jiraCredentialFix', () => {
  it('names the place in Settings and no environment variable (PAN-8217)', () => {
    expect(jiraCredentialFix()).toBe('Open Settings → Tracker Keys → Connect Jira, and sign in or save an API token there.');
  });
});

describe('jiraSiteOf', () => {
  beforeEach(() => mockLoadConfigSync.mockReturnValue({ config: { trackerKeys: {} } }));

  function withSettingsSite(jiraBaseUrl: string): void {
    mockLoadConfigSync.mockReturnValue({ config: { trackerKeys: { jiraBaseUrl } } });
  }

  it('own-issue-address.ac5: takes the project site, else the Settings site, else the connected default site', async () => {
    await selectBinding('https://connected.atlassian.net', { cloudId: 'cloud-1', workspaceId: '1'.repeat(64), deviceId: 'd' }, null);
    expect(jiraSiteOf({})).toBe('https://connected.atlassian.net');
    withSettingsSite('https://settings.atlassian.net/');
    expect(jiraSiteOf({})).toBe('https://settings.atlassian.net');
    expect(jiraSiteOf({ jira: { site: 'https://own.atlassian.net' } })).toBe('https://own.atlassian.net');
  });

  it('own-issue-address.ac5: keeps the path, and drops a user name and the last slash', () => {
    expect(jiraSiteOf({ jira: { site: 'https://someone:secret@Host.example/jira/' } })).toBe('https://host.example/jira');
  });

  it('gives null without a site, for another scheme and for a site that does not parse', () => {
    expect(jiraSiteOf({})).toBeNull();
    expect(jiraSiteOf({ jira: { site: 'ftp://host.example' } })).toBeNull();
    expect(jiraSiteOf({ jira: { site: 'acme.atlassian.net' } })).toBeNull();
  });

  it('own-issue-address.ac5: gives null when the bindings file cannot be read', async () => {
    await mkdir(dirname(jiraBindingsPath()), { recursive: true });
    await writeFile(jiraBindingsPath(), 'not json');
    expect(jiraSiteOf({})).toBeNull();
  });
});
