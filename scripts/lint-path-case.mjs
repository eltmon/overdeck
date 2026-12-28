#!/usr/bin/env node
// lint-path-case.mjs — PAN-7786: no two paths may differ only in capital letters.
//
// macOS and Windows do not tell capitals apart by default. Two such paths are
// one file there, and one overwrites the other at checkout. An import has no
// ending, so `Foo.tsx` beside `foo.ts`, or beside `foo/index.ts`, finds the
// wrong one of the two: that stopped the desktop builds of v0.102.0. Linux
// tells capitals apart, so nothing else in CI sees it.
//
//   node scripts/lint-path-case.mjs

import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/** What an import may leave out. */
const SOURCE_ENDING = /(\.d)?\.[cm]?[jt]sx?$/;

/** Each group of paths that a file system without capitals mixes up. */
export function mixedUpPaths(paths) {
  /** Without capitals: each spelling, and one path that has it. */
  const names = new Map();
  const add = (spelling, path) => {
    const key = spelling.toLowerCase();
    if (!names.has(key)) names.set(key, new Map());
    if (!names.get(key).has(spelling)) names.get(key).set(spelling, path);
  };
  for (const path of paths) {
    add(path, path);
    for (let end = path.lastIndexOf('/'); end > 0; end = path.lastIndexOf('/', end - 1)) add(`${path.slice(0, end)}/`, path.slice(0, end));
    if (!SOURCE_ENDING.test(path)) continue;
    const imported = path.replace(SOURCE_ENDING, '');
    add(imported, path);
    if (imported.endsWith('/index')) add(imported.slice(0, -'/index'.length), path);
  }
  const groups = [...names.values()].filter((spellings) => spellings.size > 1).map((spellings) => [...spellings.values()].sort().join('\n'));
  return [...new Set(groups)].map((group) => group.split('\n'));
}

function main() {
  process.chdir(fileURLToPath(new URL('..', import.meta.url)));
  const listed = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (listed.status !== 0) throw new Error(`git ls-files failed: ${listed.stderr}`);
  const paths = listed.stdout.split('\0').filter(Boolean);
  const groups = mixedUpPaths(paths);
  if (groups.length > 0) {
    console.error('lint-path-case: these differ only in capital letters, and macOS and Windows mix them up (PAN-7786). Give one of them another name:');
    for (const group of groups) console.error(`  ${group.join('\n  ')}\n`);
    process.exit(1);
  }
  console.log(`lint-path-case: ok (${paths.length} paths)`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
