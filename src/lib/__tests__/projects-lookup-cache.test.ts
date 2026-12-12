/**
 * PAN-6440: the prefix index behind resolveProjectFromIssueSync() keeps the old linear scan's
 * precedence, is built once per parsed projects object, and the resolver honors a passed config
 * snapshot. OVERDECK_HOME is an empty temp directory (no projects.yaml), set before projects.js
 * reads it at import.
 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const home = vi.hoisted(() => {
  const path = `${process.env['TMPDIR'] ?? '/tmp'}/pan-6440-projects-${process.pid}-${Date.now()}`;
  process.env['OVERDECK_HOME'] = path;
  return path;
});

mkdirSync(home, { recursive: true });
const projects = await import('../projects.js');
const { projectsPrefixIndex } = await import('../projects-lookup-cache.js');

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
      '  second:',
      '    name: Second',
      '    path: /second',
      '    issue_prefixes: [SHR]',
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
