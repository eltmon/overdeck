import { describe, expect, it } from 'vitest';

import { validateArchMap } from '../validate.js';

const TWO_REPOS = { repoKeys: ['fe', 'api'] };

function twoRepoMap(): Record<string, unknown> {
  return {
    version: 1,
    name: 'architecture',
    title: 'Services',
    groups: [{ id: 'backend', label: 'Backend' }],
    boxes: [
      {
        id: 'notifications',
        label: 'Notifications',
        group: 'backend',
        kind: 'service',
        paths: [{ repo: 'api', globs: ['src/main/java/Notification*.java'] }],
      },
      { id: 'web-app', label: 'Web app', kind: 'service', paths: [{ repo: 'fe', globs: ['src/**'] }] },
    ],
    edges: [{ from: 'web-app', to: 'notifications', label: 'REST' }],
  };
}

function boxes(map: Record<string, unknown>): Array<Record<string, unknown>> {
  return map.boxes as Array<Record<string, unknown>>;
}

function errorsOf(raw: unknown, ctx = TWO_REPOS): string[] {
  const result = validateArchMap(raw, ctx);
  if (result.ok) throw new Error('expected validation to fail');
  return result.errors;
}

describe('validateArchMap', () => {
  it('accepts a valid two-repo map and keeps its boxes', () => {
    const result = validateArchMap(twoRepoMap(), TWO_REPOS);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.map.boxes.map((b) => b.id)).toEqual(['notifications', 'web-app']);
    expect(result.map.boxes[0].paths).toEqual([{ repo: 'api', globs: ['src/main/java/Notification*.java'] }]);
    expect(result.map.edges).toEqual([{ from: 'web-app', to: 'notifications', label: 'REST' }]);
  });

  it('requires repo when the project has several repos', () => {
    const map = twoRepoMap();
    delete (boxes(map)[0].paths as Array<Record<string, unknown>>)[0].repo;
    const errors = errorsOf(map);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('boxes[0].paths[0].repo');
  });

  it('rejects a repo key the project does not have', () => {
    const map = twoRepoMap();
    (boxes(map)[0].paths as Array<Record<string, unknown>>)[0].repo = 'nope';
    expect(errorsOf(map)).toEqual([expect.stringContaining('boxes[0].paths[0].repo')]);
  });

  it('fills repo in a single-repo context', () => {
    const map = { version: 1, name: 'm', title: 'T', boxes: [{ id: 'a', label: 'A', paths: [{ globs: ['src/**'] }] }] };
    const result = validateArchMap(map, { repoKeys: ['overdeck'] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.map.boxes[0].paths[0]).toEqual({ repo: 'overdeck', globs: ['src/**'] });
  });

  it('does not check repo keys outside a project', () => {
    const map = { version: 1, name: 'm', title: 'T', boxes: [{ id: 'a', label: 'A', paths: [{ repo: 'x', globs: ['a'] }, { globs: ['b'] }] }] };
    expect(validateArchMap(map, { repoKeys: [] }).ok).toBe(true);
  });

  it('reports a duplicate box id once, at the repeated box', () => {
    const map = twoRepoMap();
    boxes(map).push({ id: 'notifications', label: 'Copy', paths: [] });
    const errors = errorsOf(map);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/^boxes\[2\]\.id: duplicate/);
  });

  it('reports an edge to an unknown box once', () => {
    const map = twoRepoMap();
    (map.edges as Array<Record<string, unknown>>)[0].to = 'ghost';
    expect(errorsOf(map)).toEqual([expect.stringMatching(/^edges\[0\]\.to: /)]);
  });

  it('reports a glob with a ".." segment once', () => {
    const map = twoRepoMap();
    (boxes(map)[1].paths as Array<Record<string, unknown>>)[0].globs = ['src/../secret'];
    expect(errorsOf(map)).toEqual([expect.stringMatching(/^boxes\[1\]\.paths\[0\]\.globs\[0\]: .*\.\./)]);
  });

  it('reports a glob starting with "/" once', () => {
    const map = twoRepoMap();
    (boxes(map)[1].paths as Array<Record<string, unknown>>)[0].globs = ['ok/**', '/etc/passwd'];
    expect(errorsOf(map)).toEqual([expect.stringMatching(/^boxes\[1\]\.paths\[0\]\.globs\[1\]: /)]);
  });

  it('reports a bad kind once', () => {
    const map = twoRepoMap();
    boxes(map)[0].kind = 'database';
    expect(errorsOf(map)).toEqual([expect.stringMatching(/^boxes\[0\]\.kind: /)]);
  });

  it('reports an unknown group once', () => {
    const map = twoRepoMap();
    boxes(map)[0].group = 'frontend';
    expect(errorsOf(map)).toEqual([expect.stringMatching(/^boxes\[0\]\.group: /)]);
  });

  it('rejects version 2', () => {
    const map = twoRepoMap();
    map.version = 2;
    expect(errorsOf(map)).toEqual([expect.stringMatching(/^version: /)]);
  });

  it('collects every error instead of stopping at the first', () => {
    const map = twoRepoMap();
    map.name = 'Bad Name';
    boxes(map)[0].kind = 'database';
    boxes(map)[1].label = '';
    expect(errorsOf(map)).toHaveLength(3);
  });

  it('allows a box with no paths', () => {
    const map = twoRepoMap();
    boxes(map).push({ id: 'stripe', label: 'Stripe', kind: 'external', paths: [] });
    expect(validateArchMap(map, TWO_REPOS).ok).toBe(true);
  });

  it('ignores unknown keys and drops them from the copy', () => {
    const map = { ...twoRepoMap(), layout: { direction: 'LR' } };
    boxes(map)[0].colour = 'red';
    const result = validateArchMap(map, TWO_REPOS);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.map).not.toHaveProperty('layout');
    expect(result.map.boxes[0]).not.toHaveProperty('colour');
  });

  it('rejects a non-object root', () => {
    expect(errorsOf([1, 2])).toEqual(['(root): must be a JSON object']);
  });

  it('rejects an empty boxes array', () => {
    const map = { ...twoRepoMap(), boxes: [], edges: [] };
    expect(errorsOf(map)).toEqual([expect.stringMatching(/^boxes: /)]);
  });
});
