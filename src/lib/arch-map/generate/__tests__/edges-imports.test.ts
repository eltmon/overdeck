/**
 * PAN-6712 WI-5: import specifiers and the boxes they point at.
 */
import { describe, expect, it } from 'vitest';

import { findImportSpecifiers, importTarget, type PackageNameRef } from '../edges-imports.js';
import type { BoxOf } from '../types.js';

/** A box resolver over fixed package dirs of repo `r`; anything else is the root box. */
const boxOf: BoxOf = (repo, path) => {
  if (repo !== 'r') return null;
  for (const [dir, id] of [
    ['packages/contracts', 'contracts'],
    ['src/dashboard/server', 'server'],
  ] as const) {
    if (path === dir || path.startsWith(`${dir}/`)) return id;
  }
  return 'root';
};

const names: PackageNameRef[] = [
  { name: '@overdeck/contracts', boxId: 'contracts' },
  { name: '@a/b-extra', boxId: 'b-extra' },
  { name: '@a/b', boxId: 'b' },
].sort((a, b) => b.name.length - a.name.length);

describe('findImportSpecifiers', () => {
  it('finds import, side-effect import, export-from, dynamic import and require specifiers', () => {
    const text = [
      "import x from '@a/b';",
      "import '@a/side';",
      'export { y } from "./y";',
      "const c = await import('@a/c/sub');",
      'const d = require("@a/d");',
      'import {',
      '  multi,',
      "} from '@a/multi';",
    ].join('\n');
    expect(findImportSpecifiers(text)).toEqual(['@a/b', '@a/side', './y', '@a/c/sub', '@a/d', '@a/multi']);
  });

  it('ignores identifiers that only end in from or import', () => {
    expect(findImportSpecifiers("const datefrom = 'x'; reimport('y');")).toEqual([]);
  });
});

describe('importTarget', () => {
  it('maps a package name and its subpaths to the package box', () => {
    expect(importTarget('@overdeck/contracts', 'src/lib/a.ts', 'r', names, boxOf)).toBe('contracts');
    expect(importTarget('@overdeck/contracts/telemetry-cli-verbs', 'src/lib/a.ts', 'r', names, boxOf)).toBe('contracts');
  });

  it('prefers the longest matching package name', () => {
    expect(importTarget('@a/b-extra/x', 'src/a.ts', 'r', names, boxOf)).toBe('b-extra');
    expect(importTarget('@a/b/x', 'src/a.ts', 'r', names, boxOf)).toBe('b');
  });

  it('returns null for a package outside the workspace', () => {
    expect(importTarget('react', 'src/a.ts', 'r', names, boxOf)).toBeNull();
  });

  it('resolves a relative import across a package boundary into the target box', () => {
    expect(importTarget('../../packages/contracts/src/x', 'src/lib/a.ts', 'r', names, boxOf)).toBe('contracts');
    expect(importTarget('./b.js', 'src/lib/a.ts', 'r', names, boxOf)).toBe('root');
  });

  it('returns null for a relative import that leaves the repo', () => {
    expect(importTarget('../../../x', 'a/b.ts', 'r', names, boxOf)).toBeNull();
    expect(importTarget('..', 'a.ts', 'r', names, boxOf)).toBeNull();
  });
});
