import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { checkBuiltBundles, checkTrackedBundles, findBareImports } from '../../../scripts/check-hook-bundles.mjs';

/**
 * PAN-5879 / PAN-5104 / PAN-6079: the hook bundles are build output in
 * dist/hooks/, never committed. `lint:hook-bundles` builds them into a temp dir
 * and fails on a bare import or on a bundle git still tracks; these tests lock
 * both rules.
 */

const dirs: string[] = [];
const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'hook-bundle-test-'));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('findBareImports', () => {
  it('reports a workspace package left external', () => {
    const text = 'import { EFFORT_LEVELS } from "@overdeck/contracts";\nimport { join } from "path";\n';
    expect(findBareImports(text)).toEqual(['@overdeck/contracts']);
  });

  it('accepts node builtins, node: and bun: specifiers, and relative paths', () => {
    const text = [
      'import { readFileSync } from "fs";',
      'import { promisify } from "node:util";',
      'import { mkdir } from "fs/promises";',
      'import "./side-effect.js";',
      'const m = await import("node:sqlite");',
      'const b = await import("bun:sqlite");',
    ].join('\n');
    expect(findBareImports(text)).toEqual([]);
  });

  it('reports dynamic imports and re-exports of packages', () => {
    const text = 'export { x } from "yaml";\nconst m = await import("drizzle-orm");\n';
    expect(findBareImports(text)).toEqual(['drizzle-orm', 'yaml']);
  });
});

describe('findBareImports catches CommonJS requires (PAN-6079)', () => {
  it('reports a package tsdown kept as __require', () => {
    expect(findBareImports('var y = __require("yaml");')).toEqual(['yaml']);
  });

  it('reports a plain require of a package', () => {
    expect(findBareImports('const m = require("left-pad");')).toEqual(['left-pad']);
  });

  it('accepts required builtins', () => {
    expect(findBareImports('__require("buffer"); __require("process"); require("node:fs")')).toEqual([]);
  });

  it('fails a built bundle that keeps __require("yaml")', () => {
    const build = scratch();
    writeFileSync(join(build, 'record-cost-event.js'), 'var y = __require("yaml");\n');
    expect(checkBuiltBundles(build)).toEqual([expect.stringContaining('imports yaml')]);
  });
});

describe('checkBuiltBundles', () => {
  it('fails when the build emitted nothing', () => {
    expect(checkBuiltBundles(scratch())).toEqual([expect.stringContaining('produced no bundles')]);
  });

  it('reports a bundle that still imports a package, naming the package', () => {
    const build = scratch();
    writeFileSync(join(build, 'record-cost-event.js'), 'import x from "yaml";\nx();\n');
    const problems = checkBuiltBundles(build);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('sync-sources/hooks/record-cost-event.js builds a bundle that imports yaml');
  });

  it('accepts a bundle that imports only builtins', () => {
    const build = scratch();
    writeFileSync(join(build, 'hook.js'), 'import "node:fs";\n');
    expect(checkBuiltBundles(build)).toEqual([]);
  });
});

describe('the hook program overdeck-hook.cjs (PAN-8130)', () => {
  const problemsOf = (text: string): string[] => {
    const build = scratch();
    writeFileSync(join(build, 'overdeck-hook.cjs'), text);
    return checkBuiltBundles(build);
  };

  it('accepts a small program that requires only builtins', () => {
    expect(problemsOf('let fs = require("node:fs");\n')).toEqual([]);
  });

  it('fails when it is larger than 150 KB', () => {
    expect(problemsOf(`//${'x'.repeat(150 * 1024)}\n`)).toEqual([expect.stringContaining('at most 153600 are allowed')]);
    expect(problemsOf('x'.repeat(150 * 1024))).toEqual([]);
  });

  it('fails when it requires a package', () => {
    expect(problemsOf('let y = require("yaml");\n')).toEqual([expect.stringContaining('imports yaml')]);
  });

  it('fails when it calls fetch', () => {
    expect(problemsOf('await fetch("http://localhost");\n')).toEqual([expect.stringContaining('calls fetch')]);
  });
});

describe('checkTrackedBundles (PAN-6079)', () => {
  it('passes when git tracks no bundle', () => {
    expect(checkTrackedBundles([])).toEqual([]);
  });

  it('tells the author to git rm a tracked bundle', () => {
    const problems = checkTrackedBundles(['sync-sources/hooks/record-cost-event.js']);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('sync-sources/hooks/record-cost-event.js');
    expect(problems[0]).toContain('git rm');
  });
});
