import { describe, expect, it } from 'vitest';

import { arrangeProjects } from '../projectOrder';

const project = (name: string, owner?: string) => ({ key: `${name}-key`, name, owner });
const keys = (names: string[]) => new Set(names.map((name) => `${name}-key`));
const names = (sections: ReturnType<typeof arrangeProjects<ReturnType<typeof project>>>) => sections.map((s) => [s.id, s.owner, s.projects.map((p) => p.name).join(' ')]);
const used = (times: Record<string, number>) => Object.fromEntries(Object.entries(times).map(([name, at]) => [`${name}-key`, at]));

const TWELVE = 'l k j i h g f e d c b a'.split(' ').map((name, i) => project(name, i % 2 ? 'Zen' : 'acme'));

describe('arrangeProjects', () => {
  it('gives stars by name, the newest eight used without a star, then the rest by owner in input order', () => {
    const lastUsed = used({ a: 1, b: 2, c: 3, d: 4, e: 5, f: 6, g: 7, h: 8, i: 9, j: 9 });
    expect(names(arrangeProjects(TWELVE, { stars: keys(['j', 'c']), lastUsed }))).toEqual([
      ['starred', null, 'c j'],
      ['used', null, 'i h g f e d b a'],
      ['owner', 'acme', 'l'],
      ['owner', 'Zen', 'k'],
    ]);
  });

  it('keeps the owner groups in input order and uses the name for an equal time', () => {
    expect(names(arrangeProjects(TWELVE, { stars: new Set(), lastUsed: used({ b: 5, a: 5 }) }))).toEqual([
      ['used', null, 'a b'],
      ['owner', 'acme', 'l j h f d'],
      ['owner', 'Zen', 'k i g e c'],
    ]);
  });

  it('shows no Used lately with eight projects or fewer', () => {
    const eight = TWELVE.slice(0, 8);
    expect(names(arrangeProjects(eight, { stars: keys(['l']), lastUsed: used({ k: 4 }) })).map(([id]) => id)).toEqual(['starred', 'owner', 'owner']);
  });

  it('gives no section without projects, and ignores keys it does not know', () => {
    expect(arrangeProjects([], { stars: keys(['gone']), lastUsed: used({ gone: 4 }) })).toEqual([]);
    expect(names(arrangeProjects([project('a')], { stars: keys(['a']), lastUsed: {} }))).toEqual([['starred', null, 'a']]);
  });
});
