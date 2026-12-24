import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

// PAN-7178: scripts/list-circular-deps.mjs replaces the madge command line in
// lint-circular-deps.sh. It must report what madge reports, so both run here on
// one tree that has every form of import the guard has to see.
const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const SCRIPT = join(REPO, 'scripts', 'list-circular-deps.mjs');
const MADGE = join(REPO, 'node_modules', '.bin', 'madge');
const MADGE_ARGS = ['--extensions', 'ts,tsx', '--exclude', '\\/(__tests__|__mocks__)\\/|\\.(test|spec)\\.(ts|tsx)$|\\.d\\.ts$', 'src/'];
const nested = '`a ${`b ${1}`} c`';

const FILES: Record<string, string> = {
  // One cycle for each way to import.
  'src/static-a.ts': "import { b } from './static-b.js';\nexport const a = b;\n",
  'src/static-b.ts': "import { a } from './static-a.js';\nexport const b = 1;\n",
  'src/type-a.ts': "import type { B } from './type-b';\nexport type A = B;\n",
  'src/type-b.ts': "export type B = import('./type-a').A | 1;\n",
  'src/export-a.ts': "export * from './export-b.js';\n",
  'src/export-b.tsx': "export { x } from './export-a.js';\nexport const view = <div>{'./static-a.js'}</div>;\n",
  // A dynamic import after nested template strings: a token scanner loses it.
  'src/dynamic-a.ts': `const t = ${nested};\nexport const load = async () => import('./dynamic-b.js');\n`,
  'src/dynamic-b.ts': "import './dynamic-a.js';\n",
  'src/equals-a.ts': "import b = require('./folder');\nexport = b;\n",
  'src/folder/index.ts': "import '../equals-a.js';\n",
  // A cycle through a file outside src/, and a longer one.
  'src/outside-a.ts': "import '../shared/outside-b.js';\n",
  'shared/outside-b.ts': "import '../src/outside-a.js';\n",
  'src/long-1.ts': "import './long-2.js';\n",
  'src/long-2.ts': "import './long-3.js';\nimport './static-a.js';\n",
  'src/long-3.ts': "import './long-1.js';\n",
  // Not cycles: a comment, text, a missing file, a package, and files that are left out.
  'src/none-a.ts': "// import './none-b.js'\nexport const s = \"import './none-b.js'\";\nimport './missing.js';\nimport 'node:fs';\nimport './none-c.js';\n",
  'src/none-b.ts': "import './none-a.js';\n",
  'src/none-c.ts': "export const load = (n: string) => import(`./${n}.js`);\n",
  'src/lib/__tests__/helper.ts': "import '../tested.js';\n",
  'src/lib/tested.ts': "import './__tests__/helper.js';\n",
  'src/one.test.ts': "import './static-a.js';\nimport '../helpers/tools.js';\n",
  'helpers/tools.ts': "import './more.js';\n",
  'helpers/more.ts': "import './tools.js';\n",
};

let root: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'list-circular-deps-'));
  for (const [path, content] of Object.entries(FILES)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

const run = (args: string[]) => JSON.parse(
  execFileSync(process.execPath, args, { cwd: root, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }),
) as unknown;

describe('list-circular-deps.mjs (PAN-7178)', () => {
  it('finds the same cycles as madge, for every form of import', { timeout: 30_000 }, () => {
    const cycles = run([SCRIPT]) as string[][];

    // madge exits 1 when it finds cycles, so take its graph and its cycles apart.
    let madgeCycles: unknown;
    try {
      madgeCycles = run([MADGE, '--circular', '--json', ...MADGE_ARGS]);
    } catch (error) {
      madgeCycles = JSON.parse((error as { stdout: string }).stdout);
    }
    expect(cycles).toEqual(madgeCycles);
    expect(cycles.map((cycle) => [...cycle].sort().join(' '))).toEqual(expect.arrayContaining([
      'static-a.ts static-b.ts',
      'type-a.ts type-b.ts',
      'export-a.ts export-b.tsx',
      'dynamic-a.ts dynamic-b.ts',
      'equals-a.ts folder/index.ts',
      '../shared/outside-b.ts outside-a.ts',
      'long-1.ts long-2.ts long-3.ts',
      '../helpers/more.ts ../helpers/tools.ts',
    ]));
    expect(cycles).toHaveLength(8);
  });

  it('builds the same import graph as madge', { timeout: 30_000 }, () => {
    expect(run([SCRIPT, '--graph'])).toEqual(run([MADGE, '--json', ...MADGE_ARGS]));
  });
});

describe('list-circular-deps.mjs cache (PAN-7191)', () => {
  let tree: string;
  const write = (path: string, content: string) => {
    mkdirSync(dirname(join(tree, path)), { recursive: true });
    writeFileSync(join(tree, path), content);
  };
  const cycles = (...args: string[]) => (JSON.parse(
    execFileSync(process.execPath, [SCRIPT, ...args], { cwd: tree, encoding: 'utf-8' }),
  ) as string[][]).map((cycle) => [...cycle].sort().join(' ')).sort();
  const cacheFile = () => join(tree, '.cache', 'circular-deps.json');

  beforeEach(() => {
    tree = mkdtempSync(join(tmpdir(), 'list-circular-deps-cache-'));
    write('src/a.ts', "import './b.js';\n");
    write('src/b.ts', 'export const b = 1;\n');
    write('src/c.ts', "import './d';\n");
    write('src/d/index.ts', 'export const d = 1;\n');
  });

  afterEach(() => rmSync(tree, { recursive: true, force: true }));

  it('finds a cycle that a changed file adds, and forgets one that a change removes', { timeout: 30_000 }, () => {
    expect(cycles()).toEqual([]);
    write('src/b.ts', "import './a.js';\n");
    expect(cycles()).toEqual(['a.ts b.ts']);
    write('src/b.ts', 'export const b = 1;\n');
    expect(cycles()).toEqual([]);
  });

  it('finds a cycle through unchanged files when a new file changes what an import means', { timeout: 30_000 }, () => {
    expect(cycles()).toEqual([]);
    // './d' in the unchanged c.ts now means d.ts, not d/index.ts.
    write('src/d.ts', "import './c.js';\n");
    expect(cycles()).toEqual(['c.ts d.ts']);
  });

  it('ignores a cache that is broken or from another version, and keeps only entries in use', { timeout: 30_000 }, () => {
    write('src/b.ts', "import './a.js';\n");
    write('.cache/circular-deps.json', '{broken');
    expect(cycles()).toEqual(['a.ts b.ts']);

    const cache = JSON.parse(readFileSync(cacheFile(), 'utf-8')) as { version: string; imports: Record<string, string[]> };
    expect(Object.keys(cache.imports)).toHaveLength(4);
    const emptied = Object.fromEntries(Object.keys(cache.imports).map((key) => [key, []]));
    writeFileSync(cacheFile(), JSON.stringify({ version: 'other', imports: { ...emptied, 'ts old': [] } }));
    expect(cycles()).toEqual(['a.ts b.ts']);
    expect(readFileSync(cacheFile(), 'utf-8')).not.toContain('ts old');
  });

  it('neither reads nor writes the cache with --no-cache', { timeout: 30_000 }, () => {
    expect(cycles('--no-cache')).toEqual([]);
    expect(existsSync(cacheFile())).toBe(false);
  });
});
