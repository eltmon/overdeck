/**
 * PAN-6440: the prefix index behind resolveProjectFromIssueSync() keeps the old linear scan's
 * precedence, is built once per parsed projects object, and the resolver honors a passed config
 * snapshot. loadProjectsConfigSync() skips its stat calls inside the stat TTL window.
 * OVERDECK_HOME is a temp directory, set before projects.js reads it at import.
 */
import { existsSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const home = vi.hoisted(() => {
  const path = `${process.env['TMPDIR'] ?? '/tmp'}/pan-6440-projects-${process.pid}-${Date.now()}`;
  process.env['OVERDECK_HOME'] = path;
  return path;
});

mkdirSync(home, { recursive: true });
const projects = await import('../projects.js');
const { projectsPrefixIndex, _setProjectsStatTtlForTests } = await import('../projects-lookup-cache.js');

type Cfg = { name: string; path: string; issue_prefix?: string; issue_prefixes?: string[] };
const single = (p: Cfg) => p.issue_prefix;

afterAll(() => { rmSync(home, { recursive: true, force: true }); });

describe('projectsPrefixIndex (PAN-6440)', () => {
  const config: Record<string, Cfg> = {
    alpha: { name: 'Alpha', path: '/a', issue_prefix: 'abc' },
    beta: { name: 'Beta', path: '/b', issue_prefixes: ['BE', 'bx'] },
    'my-proj': { name: 'Mine', path: '/m' },
    empty: { name: 'Empty', path: '/e', issue_prefixes: [] },
    dup: { name: 'Dup', path: '/d', issue_prefix: 'ABC' },
  };

  it('indexes the single prefix, upper-cased, with it as linearTeam', () => {
    const entry = projectsPrefixIndex(config, single).get('ABC');
    expect(entry?.key).toBe('alpha');
    expect(entry?.linearTeam).toBe('abc');
  });

  it('indexes each issue_prefixes entry with the matching entry as linearTeam', () => {
    const index = projectsPrefixIndex(config, single);
    expect(index.get('BE')).toMatchObject({ key: 'beta', linearTeam: 'BE' });
    expect(index.get('BX')).toMatchObject({ key: 'beta', linearTeam: 'bx' });
  });

  it('derives a prefix from the key only when the project has no prefixes', () => {
    const index = projectsPrefixIndex(config, single);
    expect(index.get('MYPROJ')).toMatchObject({ key: 'my-proj', linearTeam: undefined });
    expect(index.get('EMPTY')).toBeUndefined();
  });

  it('gives a contested prefix to the first project in insertion order', () => {
    expect(projectsPrefixIndex(config, single).get('ABC')?.key).toBe('alpha');
  });

  it('returns the identical Map for the same projects object', () => {
    expect(projectsPrefixIndex(config, single)).toBe(projectsPrefixIndex(config, single));
    expect(projectsPrefixIndex({ ...config }, single)).not.toBe(projectsPrefixIndex(config, single));
  });
});

describe('resolveProjectFromIssueSync with the prefix index (PAN-6440)', () => {
  beforeEach(() => { rmSync(projects.PROJECTS_CONFIG_FILE, { force: true }); });

  it('resolves against a passed config while no projects.yaml exists', () => {
    expect(existsSync(projects.PROJECTS_CONFIG_FILE)).toBe(false);
    const resolved = projects.resolveProjectFromIssueSync('ABC-1', [], {
      projects: { abc: { name: 'Abc', path: '/x', issue_prefix: 'ABC' } },
    });
    expect(resolved).toEqual({ projectKey: 'abc', projectName: 'Abc', projectPath: '/x', linearTeam: 'ABC' });
  });

  it('matches the old scan for single, array and key-derived prefixes from projects.yaml', () => {
    writeFileSync(projects.PROJECTS_CONFIG_FILE, [
      'projects:',
      '  first:',
      '    name: First',
      '    path: /first',
      '    issue_prefix: SHR',
      '  multi:',
      '    name: Multi',
      '    path: /multi',
      '    issue_prefixes: [MA, mb]',
      '  plain-key:',
      '    name: Plain',
      '    path: /plain',
      '  shr:',
      '    name: Derived',
      '    path: /derived',
      '',
    ].join('\n'));
    expect(projects.PROJECTS_CONFIG_FILE).toBe(join(home, 'projects.yaml'));
    projects.invalidateProjectsConfigCache();
    expect(projects.resolveProjectFromIssueSync('SHR-7')).toMatchObject({ projectKey: 'first', linearTeam: 'SHR' });
    expect(projects.resolveProjectFromIssueSync('MB-2')).toMatchObject({ projectKey: 'multi', linearTeam: 'mb' });
    expect(projects.resolveProjectFromIssueSync('PLAINKEY-3')).toMatchObject({ projectKey: 'plain-key', linearTeam: undefined });
    expect(projects.resolveProjectFromIssueSync('ZZZ-1')).toBeNull();
    expect(projects.resolveProjectFromIssueSync('not an issue')).toBeNull();
  });
});

describe('loadProjectsConfigSync stat TTL (PAN-6440)', () => {
  let version = 0;
  /** Rewrite projects.yaml with a distinct name and a distinct mtime. */
  const writeVersion = (name: string) => {
    writeFileSync(projects.PROJECTS_CONFIG_FILE, `projects:\n  p:\n    name: ${name}\n    path: /p\n`);
    version += 1;
    const mtime = new Date(Date.UTC(2020, 0, 1) + version * 60_000);
    utimesSync(projects.PROJECTS_CONFIG_FILE, mtime, mtime);
  };
  const loadedName = () => projects.loadProjectsConfigSync().projects['p']?.name;

  beforeEach(() => {
    vi.useFakeTimers();
    projects.invalidateProjectsConfigCache();
  });
  afterEach(() => {
    _setProjectsStatTtlForTests(null);
    projects.invalidateProjectsConfigCache();
    vi.useRealTimers();
  });

  it('returns the cached config inside the window and rereads after it', () => {
    _setProjectsStatTtlForTests(2_000);
    writeVersion('old');
    expect(loadedName()).toBe('old');
    vi.advanceTimersByTime(1_000);
    writeVersion('new');
    expect(loadedName()).toBe('old');
    vi.advanceTimersByTime(1_000);
    expect(loadedName()).toBe('new');
  });

  it('rereads at once after invalidateProjectsConfigCache()', () => {
    _setProjectsStatTtlForTests(2_000);
    writeVersion('old');
    expect(loadedName()).toBe('old');
    writeVersion('new');
    expect(loadedName()).toBe('old');
    projects.invalidateProjectsConfigCache();
    expect(loadedName()).toBe('new');
  });

  it('defaults to no window under Vitest', () => {
    writeVersion('old');
    expect(loadedName()).toBe('old');
    writeVersion('new');
    expect(loadedName()).toBe('new');
  });
});

describe('the prefix index and issue_prefixes (PAN-6605)', () => {
  afterEach(() => { rmSync(projects.PROJECTS_CONFIG_FILE, { force: true }); projects.invalidateProjectsConfigCache(); });

  it('reads issue_prefixes, and answers no project for a prefix of two (PAN-7807)', () => {
    writeFileSync(projects.PROJECTS_CONFIG_FILE, [
      'projects:',
      '  shop:', '    name: Shop', '    path: /shop', '    tracker: rally', '    issue_prefixes: [F, US, DE, TA, TC, MIN]',
      '  myn:', '    name: Myn', '    path: /myn', '    issue_prefix: MIN', '',
    ].join('\n'));
    projects.invalidateProjectsConfigCache();

    const nameOf = (issueId: string) => projects.resolveProjectFromIssueSync(issueId)?.projectName;
    expect(['F-1', 'us-2', 'DE-3', 'TA-4', 'TC-5'].map(nameOf)).toEqual(Array(5).fill('Shop'));
    expect(nameOf('MIN-1')).toBeUndefined(); // Shop and Myn share it, and nobody chose a home
    expect(nameOf('SHOP-1')).toBeUndefined(); // no prefix is made from the key
  });
});
