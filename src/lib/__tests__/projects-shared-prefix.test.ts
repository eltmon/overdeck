/**
 * PAN-7807: a ticket of a prefix that several projects share resolves to its home: the stored one,
 * else the one sharer that has its workspace, else none. A prefix with one claimant is answered as
 * before and costs no read of a membership file. OVERDECK_HOME is a temp directory, set before
 * projects.js reads it at import.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { Effect } from 'effect';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const home = vi.hoisted(() => {
  const path = `${process.env['TMPDIR'] ?? '/tmp'}/pan-7807-shared-prefix-${process.pid}-${Date.now()}`;
  process.env['OVERDECK_HOME'] = path;
  return path;
});
const touched = vi.hoisted(() => [] as string[]);

vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  const spied = <F extends (...args: never[]) => unknown>(fn: F): F =>
    ((...args: Parameters<F>) => { touched.push(String(args[0])); return fn(...args); }) as F;
  const watched = { existsSync: spied(real.existsSync), statSync: spied(real.statSync as never), readFileSync: spied(real.readFileSync as never) };
  return { ...real, ...watched, default: { ...real, ...watched } };
});

mkdirSync(home, { recursive: true });
const projects = await import('../projects.js');
const { readStoredHome, forgetStoredHome, STORED_HOME_TTL_MS, _setStoredHomeTtlForTests } = await import('../issue-home-record.js');

const recordPath = (issueId: string) => join(home, 'issue-members', `${issueId.toLowerCase()}.json`);
const recordReads = () => touched.filter((path) => path.includes('issue-members'));

function storeHome(issueId: string, key: string): void {
  mkdirSync(join(home, 'issue-members'), { recursive: true });
  writeFileSync(recordPath(issueId), JSON.stringify({ version: 1, issue: issueId, home: key, members: [] }));
}

function addWorkspace(key: string, issueId: string): void {
  mkdirSync(join(home, 'code', key, 'workspaces', `feature-${issueId.toLowerCase()}`), { recursive: true });
}

function writeProjects(entries: Record<string, string>): void {
  const yaml = Object.entries(entries)
    .map(([key, prefix]) => `  ${key}:\n    name: ${key}-name\n    path: ${join(home, 'code', key)}\n    ${prefix}\n`);
  writeFileSync(join(home, 'projects.yaml'), `projects:\n${yaml.join('')}`);
  projects.invalidateProjectsConfigCache();
}

const resolveBoth = async (issueId: string) => [
  projects.resolveProjectFromIssueSync(issueId)?.projectKey ?? null,
  (await Effect.runPromise(projects.resolveProjectFromIssue(issueId)))?.projectKey ?? null,
];

beforeEach(() => {
  writeProjects({
    analytics: 'issue_prefix: ACME',
    assistant: 'issue_prefix: ACME',
    monolith: 'issue_prefix: acme',
    'shared-lib': 'issue_prefixes: [OTHER, ACME]',
    solo: 'issue_prefix: SOLO',
  });
  touched.length = 0;
});
afterEach(() => {
  vi.useRealTimers();
  _setStoredHomeTtlForTests(null);
  for (const dir of ['issue-members', 'code']) rmSync(join(home, dir), { recursive: true, force: true });
  for (const id of ['ACME-3', 'ACME-6']) forgetStoredHome(id);
});
afterAll(() => { rmSync(home, { recursive: true, force: true }); });

describe('a ticket of a shared prefix (PAN-7807)', () => {
  it('resolves each ticket to its own stored home, in both variants', async () => {
    storeHome('ACME-3', 'monolith');
    storeHome('ACME-6', 'shared-lib');
    expect(await resolveBoth('ACME-3')).toEqual(['monolith', 'monolith']);
    expect(await resolveBoth('acme-6')).toEqual(['shared-lib', 'shared-lib']);
    expect(projects.resolveProjectFromIssueSync('ACME-6')).toEqual({
      projectKey: 'shared-lib', projectName: 'shared-lib-name', projectPath: join(home, 'code', 'shared-lib'), linearTeam: 'ACME',
    });
  });

  it('is homeless when no sharer or two sharers have its workspace, and at home when exactly one has', async () => {
    expect(await resolveBoth('ACME-3')).toEqual([null, null]);
    addWorkspace('assistant', 'ACME-3');
    expect(await resolveBoth('ACME-3')).toEqual(['assistant', 'assistant']);
    addWorkspace('monolith', 'ACME-3');
    expect(await resolveBoth('ACME-3')).toEqual([null, null]);
  });

  it('is homeless when the stored home does not share the prefix, whatever workspace exists', async () => {
    addWorkspace('assistant', 'ACME-3');
    storeHome('ACME-3', 'solo');
    expect(await resolveBoth('ACME-3')).toEqual([null, null]);
  });

  it.each(['{not json', '{"version":2}', '{"version":1,"issue":"ACME-9","home":"monolith","members":[]}'])(
    'is homeless when its record cannot be read: %s', async (text) => {
      addWorkspace('assistant', 'ACME-3');
      storeHome('ACME-3', 'monolith');
      writeFileSync(recordPath('ACME-3'), text);
      expect(await resolveBoth('ACME-3')).toEqual([null, null]);
      expect(readStoredHome('ACME-3')).toEqual({ kind: 'unreadable', path: recordPath('ACME-3') });
    });

  it('resolves against the passed config snapshot', () => {
    storeHome('ACME-3', 'two');
    const project = (name: string) => ({ name, path: `/x/${name}`, issue_prefix: 'ACME' });
    const config = { projects: { one: project('one'), two: project('two') } };
    expect(projects.resolveProjectFromIssueSync('ACME-3', [], config)?.projectKey).toBe('two');
  });

  it('names the claimants of a prefix in registry order', () => {
    expect(projects.projectsForPrefix('acme').map(({ key }) => key)).toEqual(['analytics', 'assistant', 'monolith', 'shared-lib']);
    expect(projects.projectsForPrefix('SOLO').map(({ key }) => key)).toEqual(['solo']);
    expect(projects.projectsForPrefix('NONE')).toEqual([]);
  });
});

describe('a prefix with one claimant (PAN-7807 NFR-1)', () => {
  it('answers as before and reads no membership file', async () => {
    writeProjects({ solo: 'issue_prefix: SOLO', derived: 'issue_prefixes: [DE, SOLOX]', 'my-proj': 'tracker: linear', myproj: 'issue_prefix: MYPROJ' });
    storeHome('SOLO-1', 'derived');
    touched.length = 0;
    expect(await resolveBoth('SOLO-1')).toEqual(['solo', 'solo']);
    expect(await resolveBoth('SOLOX-1')).toEqual(['derived', 'derived']);
    // A prefix derived from a key does not count as a second claimant: the first in the file keeps it.
    expect(await resolveBoth('MYPROJ-1')).toEqual(['my-proj', 'my-proj']);
    expect(await resolveBoth('NONE-1')).toEqual([null, null]);
    expect(recordReads()).toEqual([]);
  });

  it('counts a project that names the prefix twice once', async () => {
    writeProjects({ solo: 'issue_prefix: SOLO\n    issue_prefixes: [solo]' });
    expect(await resolveBoth('SOLO-1')).toEqual(['solo', 'solo']);
    expect(recordReads()).toEqual([]);
  });

  it('would notice a read: a shared prefix does read the file', () => {
    projects.resolveProjectFromIssueSync('ACME-3');
    expect(recordReads()).not.toEqual([]);
  });
});

describe('the stored-home cache', () => {
  it('asks the disk again after the TTL, or at once after forgetStoredHome', () => {
    vi.useFakeTimers();
    _setStoredHomeTtlForTests(STORED_HOME_TTL_MS);
    const resolve = () => projects.resolveProjectFromIssueSync('ACME-3')?.projectKey ?? null;
    expect(resolve()).toBeNull();
    storeHome('ACME-3', 'monolith');
    expect(resolve()).toBeNull();
    vi.advanceTimersByTime(STORED_HOME_TTL_MS);
    expect(resolve()).toBe('monolith');
    storeHome('ACME-3', 'analytics');
    expect(resolve()).toBe('monolith');
    forgetStoredHome('ACME-3');
    expect(resolve()).toBe('analytics');
    rmSync(recordPath('ACME-3'));
    addWorkspace('assistant', 'ACME-3');
    forgetStoredHome('ACME-3');
    expect(resolve()).toBe('assistant');
  });
});
