/**
 * PAN-6712 WI-7: box ids, cover globs, groups and the box resolver.
 */
import { describe, expect, it } from 'vitest';

import { validateArchMap } from '../../validate.js';
import { buildBoxes, coverGlobs, makeBoxResolver, slugBoxId } from '../boxes.js';
import type { DetectedPackage, RepoScan } from '../types.js';

function scan(key: string, files: string[] | null, packages: DetectedPackage[] = [], rootName: string | null = null): RepoScan {
  return { key, dir: `/checkouts/${key}`, files: files === null ? null : [...files].sort(), rootName, packages, dependencies: [] };
}

const npm = (dir: string, name: string): DetectedPackage => ({ dir, name, layout: 'npm-workspaces' });

describe('slugBoxId', () => {
  it('slugs package names into valid ids', () => {
    expect(slugBoxId('@overdeck/contracts')).toBe('overdeck-contracts');
    expect(slugBoxId('@myn/ui')).toBe('myn-ui');
    expect(slugBoxId('lib:core')).toBe('lib-core');
    expect(slugBoxId('My Repo!')).toBe('my-repo');
    expect(slugBoxId('__')).toBe('box');
    expect(slugBoxId('x'.repeat(100))).toHaveLength(64);
  });
});

describe('coverGlobs', () => {
  const files = ['README.md', 'src/index.ts', 'src/lib/x.ts', 'packages/a/package.json', 'src/dashboard/server/package.json'];

  it('covers the whole repo when no package sits inside', () => {
    expect(coverGlobs(files, '', [])).toEqual(['**']);
    expect(coverGlobs(files, 'packages/a', ['src/dashboard/server'])).toEqual(['packages/a/**']);
  });

  it('keeps nested package dirs out of the root box', () => {
    expect(coverGlobs(files, '', ['packages/a', 'src/dashboard/server'])).toEqual(['*', 'src/*', 'src/lib/**']);
  });

  it('skips .pan and .overdeck at the repo root', () => {
    expect(coverGlobs(['.pan/specs/a.json', '.overdeck/x', 'a.ts', 'p/package.json'], '', ['p'])).toEqual(['*']);
  });

  it('returns null past 200 globs', () => {
    const many = Array.from({ length: 201 }, (_, i) => `dir${String(i).padStart(3, '0')}/a.ts`);
    expect(coverGlobs([...many, 'pkg/package.json'], '', ['pkg'])).toBeNull();
  });

  it('skips a directory whose name cannot be written as a glob', () => {
    const skipped: string[] = [];
    expect(coverGlobs(['a{b}/x.ts', 'ok/x.ts', 'pkg/package.json'], '', ['pkg'], (path) => skipped.push(path))).toEqual([
      'ok/**',
    ]);
    expect(skipped).toEqual(['a{b}']);
  });
});

describe('buildBoxes', () => {
  it('builds a root box and one box per package in a single repo', () => {
    const built = buildBoxes(
      [scan('overdeck', ['package.json', 'src/a.ts', 'packages/contracts/package.json', 'packages/contracts/src/x.ts'], [npm('packages/contracts', '@overdeck/contracts')], 'overdeck')],
      { polyrepo: false, projectKey: 'overdeck' },
    );
    expect(built.groups).toEqual([]);
    expect(built.boxes).toEqual([
      { id: 'overdeck', label: 'overdeck (root)', paths: [{ repo: 'overdeck', globs: ['*', 'src/**'] }] },
      { id: 'overdeck-contracts', label: '@overdeck/contracts', kind: 'package', paths: [{ repo: 'overdeck', globs: ['packages/contracts/**'] }] },
    ]);
    expect(built.refs).toEqual([
      { repo: 'overdeck', dir: '', boxId: 'overdeck', jsName: null },
      { repo: 'overdeck', dir: 'packages/contracts', boxId: 'overdeck-contracts', jsName: '@overdeck/contracts' },
    ]);
    expect(validateArchMap({ version: 1, name: 'a', title: 't', boxes: built.boxes }, { repoKeys: ['overdeck'] }).ok).toBe(true);
  });

  it('labels a single-repo root by the project key when there is no root package name', () => {
    const built = buildBoxes([scan('proj', ['a.ts'])], { polyrepo: false, projectKey: 'proj' });
    expect(built.boxes).toEqual([{ id: 'proj', label: 'proj', paths: [{ repo: 'proj', globs: ['**'] }] }]);
  });

  it('gives every repo of a polyrepo a group and a box, even a missing checkout', () => {
    const built = buildBoxes([scan('fe', ['src/a.tsx']), scan('api', null)], { polyrepo: true, projectKey: 'myn' });
    expect(built.groups).toEqual([
      { id: 'fe', label: 'fe' },
      { id: 'api', label: 'api' },
    ]);
    expect(built.boxes).toEqual([
      { id: 'fe', label: 'fe', group: 'fe', paths: [{ repo: 'fe', globs: ['**'] }] },
      { id: 'api', label: 'api', group: 'api', paths: [{ repo: 'api', globs: ['**'] }] },
    ]);
    expect(built.warnings).toEqual(['api: /checkouts/api is not a readable git checkout; one box covers the whole repo']);
    expect(
      validateArchMap({ version: 1, name: 'a', title: 't', groups: built.groups, boxes: built.boxes }, { repoKeys: ['fe', 'api'] }).ok,
    ).toBe(true);
  });

  it('prefixes polyrepo package ids with the repo key and uses module for JVM layouts', () => {
    const built = buildBoxes(
      [scan('fe', ['ui/package.json', 'core/build.gradle'], [npm('ui', '@myn/ui'), { dir: 'core', name: 'core', layout: 'gradle' }])],
      { polyrepo: true, projectKey: 'myn' },
    );
    expect(built.boxes.map((box) => [box.id, box.kind])).toEqual([
      ['fe.core', 'module'],
      ['fe.myn-ui', 'package'],
    ]);
  });

  it('suffixes an id that is already taken', () => {
    const built = buildBoxes([scan('r', ['a/x/package.json', 'b/x/package.json'], [npm('a/x', 'x'), npm('b/x', 'X')])], {
      polyrepo: false,
      projectKey: 'r',
    });
    expect(built.boxes.map((box) => box.id)).toEqual(['x', 'x-2']);
  });

  it('throws past 500 boxes', () => {
    const packages = Array.from({ length: 501 }, (_, i) => npm(`p/${i}`, `pkg-${i}`));
    const files = packages.map((pkg) => `${pkg.dir}/package.json`);
    expect(() => buildBoxes([scan('r', files, packages)], { polyrepo: false, projectKey: 'r' })).toThrow(
      'the project has 501 packages; a map holds at most 500 boxes',
    );
  });
});

describe('makeBoxResolver', () => {
  it('maps a path to the longest package dir, else the root box', () => {
    const boxOf = makeBoxResolver([
      { repo: 'o', dir: '', boxId: 'root', jsName: null },
      { repo: 'o', dir: 'src/dashboard', boxId: 'dash', jsName: null },
      { repo: 'o', dir: 'src/dashboard/server', boxId: 'server', jsName: 'server' },
    ]);
    expect(boxOf('o', 'src/dashboard/server/a.ts')).toBe('server');
    expect(boxOf('o', 'src/dashboard/serverless.ts')).toBe('dash');
    expect(boxOf('o', 'src/lib/a.ts')).toBe('root');
    expect(boxOf('other', 'src/lib/a.ts')).toBeNull();
  });

  it('returns null outside every package of a repo with no root box', () => {
    const boxOf = makeBoxResolver([{ repo: 'o', dir: 'pkg', boxId: 'pkg', jsName: null }]);
    expect(boxOf('o', 'src/a.ts')).toBeNull();
  });
});
