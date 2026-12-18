import { describe, expect, it } from 'vitest';
import { DEFAULT_EXCLUDES, compileGlob, compileGlobs, isExcluded } from '../node/globs.js';

describe('compileGlob', () => {
  it('matches **/dir/** at the root and at any depth', () => {
    const glob = compileGlob('**/dist/**');
    expect(glob.test('dist/b.js')).toBe(true);
    expect(glob.test('a/dist/b.js')).toBe(true);
    expect(glob.test('a/b/dist/c/d.js')).toBe(true);
    expect(glob.test('a/distant/b.js')).toBe(false);
    expect(glob.test('dist.js')).toBe(false);
  });

  it('anchors a pattern without **/ at the root', () => {
    const glob = compileGlob('*.map');
    expect(glob.test('a.map')).toBe(true);
    expect(glob.test('src/a.map')).toBe(false);
    expect(compileGlob('**/*.map').test('src/a.map')).toBe(true);
    expect(compileGlob('**/*.map').test('a.map')).toBe(true);
  });

  it('keeps * and ? inside one segment', () => {
    expect(compileGlob('src/*.ts').test('src/a.ts')).toBe(true);
    expect(compileGlob('src/*.ts').test('src/a/b.ts')).toBe(false);
    expect(compileGlob('a?c').test('abc')).toBe(true);
    expect(compileGlob('a?c').test('a/c')).toBe(false);
  });

  it('treats regex characters literally', () => {
    expect(compileGlob('a+b(c).txt').test('a+b(c).txt')).toBe(true);
    expect(compileGlob('**/*.min.js').test('x/aminjs')).toBe(false);
    expect(compileGlob('**/*.min.js').test('x/a.min.js')).toBe(true);
  });

  it('matches everything below a trailing **', () => {
    expect(compileGlob('docs/**').test('docs/a/b.md')).toBe(true);
    expect(compileGlob('docs/**').test('other/docs/a.md')).toBe(false);
  });
});

describe('DEFAULT_EXCLUDES', () => {
  const regexes = compileGlobs(DEFAULT_EXCLUDES);
  it('drops generated paths and keeps real history', () => {
    expect(isExcluded('node_modules/x.js', regexes)).toBe(true);
    expect(isExcluded('packages/a/dist/index.js', regexes)).toBe(true);
    expect(isExcluded('build/out.txt', regexes)).toBe(true);
    expect(isExcluded('.tmp/mock.html', regexes)).toBe(true);
    expect(isExcluded('vendor/lib.min.js', regexes)).toBe(true);
    expect(isExcluded('a.js.map', regexes)).toBe(true);
    expect(isExcluded('src/index.ts', regexes)).toBe(false);
    expect(isExcluded('.pan/drafts/PAN-1.md', regexes)).toBe(false);
  });
});
