import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { compareHookBundles, findBareImports, normalizeBundle } from '../../../scripts/check-hook-bundles.mjs';

/**
 * PAN-5879 / PAN-5104: the committed cost hook bundle went stale because the
 * pre-push guard only watched the hook's own .ts file, not the src/lib code the
 * bundle inlines. `lint:hook-bundles` rebuilds and compares; these tests lock
 * the comparison and the bare-import rule it applies to the rebuilt output.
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

describe('normalizeBundle', () => {
  it('collapses Bun and pnpm store paths in region comments only', () => {
    const bun = '//#region ../../node_modules/.bun/yaml@2.9.1/node_modules/yaml/dist/nodes/Alias.js\nconst x = 1;';
    const hoisted = '//#region ../../node_modules/yaml/dist/nodes/Alias.js\nconst x = 1;';
    const pnpm = '//#region ../../node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/nodes/Alias.js\nconst x = 1;';
    expect(normalizeBundle(bun)).toBe(hoisted);
    expect(normalizeBundle(pnpm)).toBe(hoisted);
  });

  it('leaves code lines that mention a store path unchanged', () => {
    const code = 'const p = "node_modules/.bun/yaml@2.9.1/node_modules/yaml";';
    expect(normalizeBundle(code)).toBe(code);
  });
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

describe('compareHookBundles', () => {
  it('passes when every built output matches its committed copy', () => {
    const hooks = scratch();
    const build = scratch();
    for (const dir of [hooks, build]) {
      writeFileSync(join(dir, 'hook.js'), 'import { join } from "path";\nexport const a = 1;\n');
      writeFileSync(join(dir, 'hook.d.ts'), 'export {};\n');
    }
    expect(compareHookBundles(hooks, build)).toEqual([]);
  });

  it('passes when only the install layout in region comments differs', () => {
    const hooks = scratch();
    const build = scratch();
    writeFileSync(join(hooks, 'hook.js'), '//#region ../../node_modules/.bun/yaml@2.9.1/node_modules/yaml/a.js\nx();\n');
    writeFileSync(join(build, 'hook.js'), '//#region ../../node_modules/yaml/a.js\nx();\n');
    expect(compareHookBundles(hooks, build)).toEqual([]);
  });

  it('fails on a stale committed bundle and names the first differing line', () => {
    const hooks = scratch();
    const build = scratch();
    writeFileSync(join(hooks, 'record-cost-event.js'), "if (has('agents')) return;\n");
    writeFileSync(join(build, 'record-cost-event.js'), "if (has('events')) return;\n");
    const problems = compareHookBundles(hooks, build);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('sync-sources/hooks/record-cost-event.js is stale');
    expect(problems[0]).toContain('npm run build:scripts');
    expect(problems[0]).toContain("committed: if (has('agents')) return;");
  });

  it('fails when a built output has no committed copy', () => {
    const hooks = scratch();
    const build = scratch();
    writeFileSync(join(build, 'new-hook.js'), 'export {};\n');
    expect(compareHookBundles(hooks, build)).toEqual([
      expect.stringContaining('sync-sources/hooks/new-hook.js is missing'),
    ]);
  });

  it('fails when the rebuilt bundle still imports a package', () => {
    const hooks = scratch();
    const build = scratch();
    for (const dir of [hooks, build]) writeFileSync(join(dir, 'hook.js'), 'import { x } from "@overdeck/contracts";\n');
    expect(compareHookBundles(hooks, build)).toEqual([
      expect.stringContaining('imports @overdeck/contracts, which cannot resolve at ~/.overdeck/bin/'),
    ]);
  });

  it('fails when the build emitted nothing', () => {
    expect(compareHookBundles(scratch(), scratch())).toEqual([expect.stringContaining('produced no bundles')]);
  });
});
