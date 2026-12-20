/** PAN-6924 WI-4: which Jira grant this machine uses for each site. */
import { mkdtemp, readdir, readFile, rm, stat, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  canonicalJiraSite,
  clearBinding,
  clearJiraBindingsSnapshot,
  JiraBindingConflictError,
  jiraBindingsPath,
  jiraBindingsSnapshot,
  markDisconnected,
  primeJiraBindings,
  selectBinding,
  updateBindingDevice,
} from '../../../../src/lib/tracker/jira-bindings.js';

const A = 'https://a.atlassian.net';
const B = 'https://b.atlassian.net';
const grant = (fill: string, deviceId = 'device-1') => ({ cloudId: `cloud-${fill}`, workspaceId: fill.repeat(64), deviceId });
const selected = (fill: string, deviceId?: string) => ({ state: 'selected', ...grant(fill, deviceId) });

let home = '';
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'overdeck-jira-bindings-'));
  vi.stubEnv('OVERDECK_HOME', home);
  clearJiraBindingsSnapshot();
});
afterEach(async () => {
  clearJiraBindingsSnapshot();
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

const onDisk = async (): Promise<unknown> => JSON.parse(await readFile(jiraBindingsPath(), 'utf8')) as unknown;

describe('jira-bindings (PAN-6924 WI-4)', () => {
  it('is empty without a file', () => {
    expect(jiraBindingsSnapshot()).toEqual({ version: 1, defaultSite: null, sites: {} });
  });

  it('stale replacement cannot change identity', async () => {
    await selectBinding(A, grant('1'), null);
    const before = await onDisk();
    for (const stale of [null, '2'.repeat(64)]) await expect(selectBinding(A, grant('3'), stale)).rejects.toBeInstanceOf(JiraBindingConflictError);
    expect(await onDisk()).toEqual(before);
    await selectBinding(A, grant('3'), '1'.repeat(64));
    expect(jiraBindingsSnapshot().sites[A]).toEqual(selected('3'));
  });

  it('of two selections that saw the same state, one wins', async () => {
    const results = await Promise.allSettled([selectBinding(A, grant('1'), null), selectBinding(A, grant('2'), null)]);
    expect(results.map((result) => result.status)).toEqual(['fulfilled', 'rejected']);
    expect(jiraBindingsSnapshot().sites[A]).toEqual(selected('1'));
  });

  it('the first site becomes the default and a second one leaves it', async () => {
    await selectBinding(A, grant('1'), null);
    await selectBinding(B, grant('2'), null);
    expect(jiraBindingsSnapshot()).toEqual({ version: 1, defaultSite: A, sites: { [A]: selected('1'), [B]: selected('2') } });
  });

  it('a disconnected marker survives a restart, and the site can be connected again', async () => {
    await selectBinding(A, grant('1'), null);
    await selectBinding(B, grant('2'), null);
    expect(await markDisconnected('1'.repeat(64))).toBe(true);
    vi.resetModules();
    const restarted = await import('../../../../src/lib/tracker/jira-bindings.js');
    expect(restarted.jiraBindingsSnapshot()).toMatchObject({ defaultSite: A, sites: { [A]: { state: 'disconnected' }, [B]: selected('2') } });
    expect(await onDisk()).toMatchObject({ sites: { [A]: { state: 'disconnected' } } });
    await selectBinding(A, grant('4'), null);
    expect(jiraBindingsSnapshot().sites[A]).toEqual(selected('4'));
  });

  it('ignores a grant no site uses', async () => {
    await selectBinding(A, grant('1'), null);
    const before = await onDisk();
    expect(await markDisconnected('9'.repeat(64))).toBe(false);
    expect(await updateBindingDevice('9'.repeat(64), 'device-2')).toBe(false);
    expect(await onDisk()).toEqual(before);
  });

  it('keeps both of two selections made at once, in a private file with nothing left beside it', async () => {
    await Promise.all([selectBinding(A, grant('1'), null), selectBinding(B, grant('2'), null)]);
    expect(await onDisk()).toMatchObject({ sites: { [A]: selected('1'), [B]: selected('2') } });
    expect((await stat(jiraBindingsPath())).mode & 0o777).toBe(0o600);
    expect(await readdir(dirname(jiraBindingsPath()))).toEqual(['jira-sites.json']);
  });

  it('updates only the device after a new sign-in to the same account', async () => {
    await selectBinding(A, grant('1'), null);
    expect(await updateBindingDevice('1'.repeat(64), 'device-2')).toBe(true);
    expect(jiraBindingsSnapshot().sites[A]).toEqual(selected('1', 'device-2'));
  });

  it('a primed copy follows writes and is not read from the file again', async () => {
    await selectBinding(A, grant('1'), null);
    await primeJiraBindings();
    await writeFile(jiraBindingsPath(), 'not json');
    expect(jiraBindingsSnapshot().sites[A]).toEqual(selected('1'));
    await rm(jiraBindingsPath());
    await selectBinding(B, grant('2'), null);
    expect(jiraBindingsSnapshot()).toEqual(await onDisk());
  });

  it('a corrupt file throws an error naming its path instead of being replaced', async () => {
    const good = { version: 1, defaultSite: null, sites: {} };
    for (const text of ['not json', '[]', JSON.stringify({ ...good, version: 2 }), JSON.stringify({ ...good, sites: { [`${A}/`]: { state: 'disconnected' } } }), JSON.stringify({ ...good, sites: { [A]: { ...selected('1'), workspaceId: 'x' } } })]) {
      await mkdir(dirname(jiraBindingsPath()), { recursive: true });
      await writeFile(jiraBindingsPath(), text);
      expect(() => jiraBindingsSnapshot(), text).toThrow(jiraBindingsPath());
      await expect(selectBinding(A, grant('1'), null), text).rejects.toThrow(jiraBindingsPath());
      await expect(primeJiraBindings(), text).rejects.toThrow(jiraBindingsPath());
      expect(await readFile(jiraBindingsPath(), 'utf8')).toBe(text);
    }
  });

  it('clearing a site removes its entry and its default, and keeps every other site', async () => {
    await selectBinding(A, grant('1'), null);
    await selectBinding(B, grant('2'), null);
    for (const stale of [null, '9'.repeat(64)]) await expect(clearBinding(A, stale)).rejects.toBeInstanceOf(JiraBindingConflictError);
    expect(await clearBinding(`${A}/`, '1'.repeat(64))).toBe(true);
    expect(jiraBindingsSnapshot()).toEqual({ version: 1, defaultSite: null, sites: { [B]: selected('2') } });
    expect(await clearBinding(A, null)).toBe(false);

    await markDisconnected('2'.repeat(64));
    expect(await clearBinding(B, null)).toBe(true);
    expect(jiraBindingsSnapshot()).toEqual({ version: 1, defaultSite: null, sites: {} });
    await selectBinding(B, grant('3'), null);
    expect(jiraBindingsSnapshot().defaultSite).toBe(B);
  });

  it('reads a site URL as its lower-case origin', () => {
    expect(canonicalJiraSite(' https://ACME.atlassian.net/ ')).toBe('https://acme.atlassian.net');
    expect(canonicalJiraSite('https://jira.example.com:8443/jira')).toBe('https://jira.example.com:8443');
    for (const site of ['acme.atlassian.net', 'ftp://acme.test', '']) expect(canonicalJiraSite(site)).toBeNull();
  });
});
