#!/usr/bin/env node
/**
 * Regenerates the token spend report's interactive timelapse snapshot
 * (PAN-6668): docs/token-spend-report/timelapse/player.js (the
 * @overdeck/timelapse IIFE bundle) and docs/token-spend-report/timelapse/data.json
 * (packed history up to one commit).
 *
 * Usage: node scripts/token-report/build-timelapse.mjs [--ref <ref>]   (default HEAD)
 * For the published report: git fetch origin main, then --ref origin/main,
 * then commit both files. The same ref always writes the same bytes.
 *
 * It exits 1 when the replayed history does not end at the ref's tree, when
 * gzipped data.json exceeds 3,000,000 bytes or player.js exceeds 150,000
 * bytes, or when the data holds an unmapped author alias or an email-shaped string.
 */

import { spawn } from 'node:child_process';
import { copyFile, mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PACKAGE = join(ROOT, 'packages', 'timelapse');
const OUT = join(ROOT, 'docs', 'token-spend-report', 'timelapse');
const DATA_FILE = join(OUT, 'data.json');
const PLAYER_FILE = join(OUT, 'player.js');
const CAPTIONS = join(ROOT, 'docs', 'token-spend-report', 'gource-captions.txt');
const DATA_GZIP_BUDGET = 3_000_000;
const PLAYER_BUDGET = 150_000;

/** D8: the video's author aliases, plus the product rename. Names only; emails are never read. */
const AUTHOR_MAP = {
  'Edward Becker': 'Eltmon',
  eltmon: 'Eltmon',
  'exe.dev user': 'Eltmon',
  'panopticon-agent[bot]': 'overdeck-agent[bot]',
};
// An email shape, except that "@<n>x." is a retina asset suffix in a file name
// (for example AppIcon-512@2x.png in this repository's history), not an address.
const EMAIL_SHAPE = /[A-Za-z0-9._%+-]+@(?!\d+x\.)[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;

function parseRef(argv) {
  const i = argv.indexOf('--ref');
  if (i === -1) return 'HEAD';
  const ref = argv[i + 1];
  if (!ref) throw new Error('--ref needs a value');
  return ref;
}

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: ROOT, stdio: options.capture ? ['ignore', 'pipe', 'inherit'] : 'inherit' });
    const chunks = [];
    child.stdout?.on('data', (chunk) => chunks.push(chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(Buffer.concat(chunks).toString('utf8'));
      else reject(new Error(`${command} ${args.join(' ')} exited with code ${code}`));
    });
  });
}

function size(bytes) {
  return `${bytes.toLocaleString('en-US')} bytes`;
}

async function main() {
  const ref = parseRef(process.argv.slice(2));
  await run('npm', ['--prefix', PACKAGE, 'run', 'build']);
  const builder = await import(pathToFileURL(join(PACKAGE, 'dist', 'node.mjs')).href);
  const core = await import(pathToFileURL(join(PACKAGE, 'dist', 'index.mjs')).href);
  const excludes = [...builder.DEFAULT_EXCLUDES, 'docs/token-spend-report/timelapse/**'];

  const data = await builder.buildTimelapseData({ repo: ROOT, ref, excludes, authorMap: AUTHOR_MAP, milestonesFile: CAPTIONS, title: 'Overdeck' });
  await mkdir(OUT, { recursive: true });
  await builder.writeTimelapseFile(DATA_FILE, data);
  await copyFile(join(PACKAGE, 'dist', 'timelapse.global.js'), PLAYER_FILE);
  const sha = data.meta.ref;
  console.log(`ref ${ref} -> ${sha} (${new Date(data.meta.refDate * 1000).toISOString()})`);

  let failed = false;

  // The replayed history must end exactly at the ref's tree (after excludes).
  const written = await readFile(DATA_FILE, 'utf8');
  const replayed = core.unpack(JSON.parse(written));
  const alive = new Set();
  for (const event of replayed.events) {
    if (event.action === 'D') alive.delete(event.path);
    else alive.add(event.path);
  }
  const regexes = excludes.map(builder.compileGlob);
  const tree = (await run('git', ['-c', 'core.quotePath=false', 'ls-tree', '-r', '-z', '--name-only', sha], { capture: true }))
    .split('\0')
    .filter((path) => path !== '' && !builder.isExcluded(path, regexes));
  const treeSet = new Set(tree);
  const missing = tree.filter((path) => !alive.has(path));
  const extra = [...alive].filter((path) => !treeSet.has(path));
  console.log(`final alive files: ${alive.size}; git ls-tree files after excludes: ${treeSet.size}`);
  if (missing.length > 0 || extra.length > 0) {
    failed = true;
    console.error(`alive set differs from the tree: ${missing.length} missing (${missing.slice(0, 5).join(', ')}), ${extra.length} extra (${extra.slice(0, 5).join(', ')})`);
  }

  // D8: no unmapped alias and nothing email-shaped in the public file.
  const packed = JSON.parse(written);
  const leaked = packed.authors.filter((author) => Object.hasOwn(AUTHOR_MAP, author));
  if (leaked.length > 0) {
    failed = true;
    console.error(`unmapped author aliases in data.json: ${leaked.join(', ')}`);
  }
  if (EMAIL_SHAPE.test(written)) {
    failed = true;
    console.error(`data.json contains an email-shaped string: ${EMAIL_SHAPE.exec(written)[0]}`);
  }

  const player = await readFile(PLAYER_FILE);
  const dataGzip = gzipSync(written).length;
  console.log(`data.json: ${size(Buffer.byteLength(written))} raw, ${size(dataGzip)} gzipped (budget ${size(DATA_GZIP_BUDGET)} gzipped)`);
  console.log(`player.js: ${size(player.length)} minified, ${size(gzipSync(player).length)} gzipped (budget ${size(PLAYER_BUDGET)} minified)`);
  console.log(`${replayed.events.length} events, ${packed.commits.length} commits, ${packed.authors.length} authors, ${replayed.milestones?.length ?? 0} milestones`);
  if (dataGzip > DATA_GZIP_BUDGET) {
    failed = true;
    console.error('data.json is over its gzip budget');
  }
  if (player.length > PLAYER_BUDGET) {
    failed = true;
    console.error('player.js is over its size budget');
  }
  if (failed) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
