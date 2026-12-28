/** The check of the bundles as Windows sees it: `\` between folders, `/` in what the bundler writes (PAN-7824). */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('node:path', async (original) => {
  const real = await original<typeof import('node:path')>();
  return { ...real, ...real.win32, posix: real.posix, win32: real.win32 };
});
vi.mock('node:fs', async (original) => {
  const real = await original<typeof import('node:fs')>();
  const here = (path: unknown) => String(path).replaceAll('\\', '/');
  return {
    ...real,
    existsSync: (path: string) => real.existsSync(here(path)),
    readFileSync: (path: string, options: 'utf8') => real.readFileSync(here(path), options),
    writeFileSync: (path: string, text: string) => real.writeFileSync(here(path), text),
    mkdirSync: (path: string, options: { recursive: true }) => real.mkdirSync(here(path), options),
  };
});

const { CLI_ENTRIES, SERVER_ENTRIES, bundledPackages, wrongCopies } = await import('../../../scripts/bundled-packages.mjs');
const EFFECT = '//#region node_modules/.bun/effect@4.0.0-beta.73/node_modules/effect/dist/Effect.js\nconst x = 1;\n//#endregion\n';

let dist: string;
const write = (path: string, text: string) => {
  mkdirSync(dirname(join(dist, path)), { recursive: true });
  writeFileSync(join(dist, path), text);
};
beforeEach(() => {
  dist = mkdtempSync(`${tmpdir()}/bundled-windows-`);
  for (const name of Object.keys(CLI_ENTRIES)) write(`${name}.js`, 'export {};\n');
  for (const name of Object.keys(SERVER_ENTRIES)) write(`dashboard/${name}.js`, "import './shared.js';\n");
  write('index.js', EFFECT);
  write('dashboard/shared.js', EFFECT);
});
afterEach(() => { rmSync(dist, { recursive: true }); });

it('takes the files of the server for its own', () => {
  expect(join('a', 'b')).toBe('a\\b');
  expect(wrongCopies(dist)).toEqual([]);
  expect(bundledPackages(dist).map((one) => one.name)).toEqual(['effect']);
});

it('still finds a file that loads from the other bundle', () => {
  write('cli/index.js', "import '../dashboard/shared.js';\n");
  expect(wrongCopies(dist)).toEqual([
    'the rest of dist loads files of the other bundle, which has an effect of its own: dashboard/shared.js',
    'the rest of dist has 2 copies of effect instead of one: dashboard/shared.js, index.js',
  ]);
});
