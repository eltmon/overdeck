/** PAN-7786: the guard against two paths that macOS and Windows take for one. */
import { describe, expect, it } from 'vitest';

import { mixedUpPaths } from '../../../scripts/lint-path-case.mjs';

describe('mixedUpPaths', () => {
  it.each([
    ['two source files that an import without an ending mixes up (v0.102.0)', ['a/TicketsBeingRead.tsx', 'a/ticketsBeingRead.ts']],
    ['two paths that are one', ['docs/GOD-VIEW.md', 'docs/god-view.md']],
    ['a source file and a folder with an index', ['a/Foo.tsx', 'a/foo/index.ts']],
    ['a declaration and its source', ['a/Foo.d.ts', 'a/foo.js']],
  ])('names %s', (_what, paths) => {
    expect(mixedUpPaths(['a/other.ts', ...paths])).toEqual([paths]);
  });

  it('names two folders once, however many files they hold', () => {
    expect(mixedUpPaths(['src/Foo/a.ts', 'src/Foo/b.ts', 'src/foo/c.ts'])).toEqual([['src/Foo', 'src/foo']]);
  });

  it('accepts names that differ in more, or only in their ending', () => {
    expect(mixedUpPaths(['a/Foo.tsx', 'a/Foo.test.tsx', 'a/useFoo.ts', 'a/foo.css', 'a/foo.md', 'b/foo.ts', 'a/bar.ts', 'a/bar.js', 'a/bar/index.ts', 'a/bar/x.ts'])).toEqual([]);
  });
});
