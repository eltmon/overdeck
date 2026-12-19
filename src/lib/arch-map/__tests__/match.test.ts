import { describe, expect, it } from 'vitest';

import type { ArchMap, ImpactChange, ImpactState } from '@overdeck/contracts';

import { assignChanges, boxesForPath, compileArchMap, globToRegExp, splitWorkspacePath, staticPrefix } from '../match.js';

function change(state: ImpactState, path: string, repo = 'overdeck'): ImpactChange {
  return { state, repo, path, absolutePath: null, source: { kind: 'workspace', issueId: 'PAN-1', repo, workspace: '/w', uncommitted: false } };
}

const MAP: ArchMap = {
  version: 1,
  name: 'architecture',
  title: 'Overdeck',
  boxes: [
    { id: 'lib', label: 'Library', paths: [{ repo: 'overdeck', globs: ['src/lib/**'] }] },
    { id: 'lib-x', label: 'X module', paths: [{ repo: 'overdeck', globs: ['src/lib/x/**'] }] },
    { id: 'cli', label: 'CLI', paths: [{ repo: 'overdeck', globs: ['src/cli/*.ts'] }] },
    { id: 'stripe', label: 'Stripe', kind: 'external', paths: [] },
  ],
};

describe('globToRegExp', () => {
  it('lets a leading **/ match zero or more directories', () => {
    const re = globToRegExp('**/*.proto');
    expect(re.test('a.proto')).toBe(true);
    expect(re.test('x/y/a.proto')).toBe(true);
    expect(re.test('a.protox')).toBe(false);
  });

  it('lets a trailing /** match the directory itself and everything under it', () => {
    const re = globToRegExp('src/**');
    expect(re.test('src')).toBe(true);
    expect(re.test('src/a/b.ts')).toBe(true);
    expect(re.test('srcx/a.ts')).toBe(false);
  });

  it('keeps * inside one segment', () => {
    const re = globToRegExp('src/*.ts');
    expect(re.test('src/a.ts')).toBe(true);
    expect(re.test('src/a/b.ts')).toBe(false);
  });

  it('lets /**/ match zero or more middle directories', () => {
    const re = globToRegExp('src/**/index.ts');
    expect(re.test('src/index.ts')).toBe(true);
    expect(re.test('src/a/b/index.ts')).toBe(true);
  });

  it('expands braces and matches ? as one character', () => {
    const re = globToRegExp('{fe,api}/x');
    expect(re.test('fe/x')).toBe(true);
    expect(re.test('api/x')).toBe(true);
    expect(re.test('infra/x')).toBe(false);
    expect(globToRegExp('a?.ts').test('ab.ts')).toBe(true);
    expect(globToRegExp('a?.ts').test('a/.ts')).toBe(false);
  });

  it('treats an unclosed brace and regex characters as literals', () => {
    expect(globToRegExp('a{b').test('a{b')).toBe(true);
    expect(globToRegExp('a.b').test('axb')).toBe(false);
  });
});

describe('staticPrefix', () => {
  it('stops at the first segment with a glob character', () => {
    expect(staticPrefix('src/lib/x/*.ts')).toBe('src/lib/x');
    expect(staticPrefix('**/*.ts')).toBe('');
    expect(staticPrefix('src/a.ts')).toBe('src/a.ts');
  });
});

describe('splitWorkspacePath', () => {
  const repos = [{ key: 'api', path: 'api' }, { key: 'fe', path: 'frontend' }];

  it('splits by repo key', () => {
    expect(splitWorkspacePath('api/src/A.java', repos)).toEqual({ repo: 'api', path: 'src/A.java' });
  });

  it('splits by configured repo path', () => {
    expect(splitWorkspacePath('frontend/x.ts', repos)).toEqual({ repo: 'fe', path: 'x.ts' });
  });

  it('matches a key whose configured path differs', () => {
    const myn = [...repos, { key: 'hermes-plugin', path: 'hermes-mind-your-now' }];
    expect(splitWorkspacePath('hermes-plugin/README.md', myn)).toEqual({ repo: 'hermes-plugin', path: 'README.md' });
  });

  it('prefers the longest matching prefix', () => {
    const nested = [{ key: 'svc', path: 'services' }, { key: 'svc-api', path: 'services/api' }];
    expect(splitWorkspacePath('services/api/a.ts', nested)).toEqual({ repo: 'svc-api', path: 'a.ts' });
  });

  it('returns null for an unknown prefix', () => {
    expect(splitWorkspacePath('docs/a.md', repos)).toBeNull();
  });

  it('gives a single repo the whole path', () => {
    expect(splitWorkspacePath('src/a.ts', [{ key: 'overdeck', path: '.' }])).toEqual({ repo: 'overdeck', path: 'src/a.ts' });
  });
});

describe('boxesForPath', () => {
  const compiled = compileArchMap(MAP);

  it('matches a glob path by its static prefix', () => {
    expect(boxesForPath(compiled, 'overdeck', 'src/lib/x/*.ts')).toEqual(['lib', 'lib-x']);
  });

  it('matches no box for a glob with an empty static prefix', () => {
    expect(boxesForPath(compiled, 'overdeck', '**/*.ts')).toEqual([]);
  });

  it('only matches path sets of the same repo', () => {
    expect(boxesForPath(compiled, 'other', 'src/lib/a.ts')).toEqual([]);
  });
});

describe('assignChanges', () => {
  it('counts a path in every nested box that covers it', () => {
    const { boxes } = assignChanges(MAP, [change('in_progress', 'src/lib/x/a.ts')]);
    expect(boxes.map((b) => b.boxId).sort()).toEqual(['lib', 'lib-x']);
  });

  it('puts a path no box covers in unmapped', () => {
    const { boxes, unmapped } = assignChanges(MAP, [change('proposed', 'README.md')]);
    expect(boxes).toEqual([]);
    expect(unmapped.map((c) => c.path)).toEqual(['README.md']);
  });

  it('gives a box the highest-precedence state and counts each state', () => {
    const { boxes } = assignChanges(MAP, [
      change('proposed', 'src/cli/a.ts'),
      change('made', 'src/cli/b.ts'),
      change('proposed', 'src/cli/c.ts'),
    ]);
    expect(boxes).toHaveLength(1);
    expect(boxes[0].state).toBe('made');
    expect(boxes[0].counts).toEqual({ made: 1, in_progress: 0, proposed: 2 });
    expect(boxes[0].changes.map((c) => c.path)).toEqual(['src/cli/b.ts', 'src/cli/a.ts', 'src/cli/c.ts']);
  });

  it('counts distinct files, not changes', () => {
    const { boxes } = assignChanges(MAP, [change('made', 'src/cli/a.ts'), change('made', 'src/cli/a.ts')]);
    expect(boxes[0].counts.made).toBe(1);
    expect(boxes[0].changes).toHaveLength(2);
  });

  it('sorts boxes by state, then label', () => {
    const { boxes } = assignChanges(MAP, [change('proposed', 'src/cli/a.ts'), change('in_progress', 'src/lib/x/a.ts')]);
    expect(boxes.map((b) => b.boxId)).toEqual(['lib', 'lib-x', 'cli']);
  });
});
