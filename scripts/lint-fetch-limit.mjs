#!/usr/bin/env node
// lint-fetch-limit.mjs — PAN-7164: a server-side fetch that passes an abort
// signal must read its body inside `withRequestLimit` (src/lib/time-limit.ts).
//
// On Node 22 an abort that fires as a gzip response finishes can leave
// `response.json()` pending for ever, so the signal alone is not a time limit.
//
// Counted per file: each fetch-like call (`fetch`, `fetchImpl`, `deps.fetch`,
// `dashboardFetch`, ...) whose options carry `signal`, in a file that reads a
// response body, outside a `withRequestLimit` or `withGitHubTimeout` callback.
// The files that already did this are in scripts/fetch-limit-baseline.txt
// ("<count> <path>"). A new file or a higher count fails, and so does a stale
// row. `--update` lowers and removes rows; it never raises or adds one.
//
//   node scripts/lint-fetch-limit.mjs [--update]

import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const LIMIT_HELPERS = new Set(['withRequestLimit', 'withGitHubTimeout']);
const BODY_READ = /\.(json|text|arrayBuffer|blob|formData)\(\)/;

/** The number of unbounded fetches in one source text. */
export function countUnlimitedFetches(source, path = 'file.ts') {
  if (!/signal/.test(source) || !/fetch/i.test(source) || !BODY_READ.test(source)) return 0;
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const nameOf = (callee) => (ts.isIdentifier(callee) ? callee.text
    : ts.isPropertyAccessExpression(callee) ? callee.name.text
      : ts.isParenthesizedExpression(callee) ? callee.getText(file) : '');
  let count = 0;
  const visit = (node, limited) => {
    let inside = limited;
    if (ts.isCallExpression(node)) {
      const name = nameOf(node.expression);
      if (LIMIT_HELPERS.has(name)) inside = true;
      else if (!inside && /fetch/i.test(name) && node.arguments.some((arg) => ts.isObjectLiteralExpression(arg)
        && arg.properties.some((property) => property.name?.getText(file) === 'signal'))) count += 1;
    }
    ts.forEachChild(node, (child) => visit(child, inside));
  };
  visit(file, false);
  return count;
}

function main() {
  process.chdir(fileURLToPath(new URL('..', import.meta.url)));
  const baselinePath = 'scripts/fetch-limit-baseline.txt';
  const listed = spawnSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '--', 'src', 'packages'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (listed.status !== 0) throw new Error(`git ls-files failed: ${listed.stderr}`);
  const current = new Map();
  for (const path of listed.stdout.split('\n')) {
    if (!path.endsWith('.ts') || path.startsWith('src/dashboard/frontend/') || /(\.test|\.spec|\.generated|\.d)\.ts$|\/(__tests__|tests|dist)\//.test(path)) continue;
    let source;
    try { source = readFileSync(path, 'utf8'); } catch { continue; } // deleted in the working tree
    const count = countUnlimitedFetches(source, path);
    if (count > 0) current.set(path, count);
  }

  const raw = readFileSync(baselinePath, 'utf8').split('\n');
  const header = raw.filter((line) => line.startsWith('#'));
  const baseline = new Map(raw.filter((line) => /^\d+ /.test(line)).map((line) => [line.slice(line.indexOf(' ') + 1), Number.parseInt(line, 10)]));

  const over = [...current].filter(([path, count]) => count > (baseline.get(path) ?? 0));
  const stale = [...baseline].filter(([path, count]) => (current.get(path) ?? 0) < count);
  if (process.argv.includes('--update')) {
    const rows = [...baseline.keys()].filter((path) => current.has(path)).sort().map((path) => `${Math.min(baseline.get(path), current.get(path))} ${path}`);
    writeFileSync(baselinePath, `${[...header, ...rows].join('\n')}\n`);
  } else if (stale.length > 0) {
    console.error(`lint-fetch-limit: stale rows; run node scripts/lint-fetch-limit.mjs --update\n${stale.map(([path]) => `  ${path}`).join('\n')}`);
  }
  if (over.length > 0) {
    console.error('lint-fetch-limit: a fetch with an abort signal reads its body outside withRequestLimit (src/lib/time-limit.ts), so a lost answer can hang for ever (PAN-7164):');
    for (const [path, count] of over) console.error(`  ${path}: ${count} (baseline ${baseline.get(path) ?? 0})`);
  }
  if (over.length > 0 || (stale.length > 0 && !process.argv.includes('--update'))) process.exit(1);
  console.log(`lint-fetch-limit: ok (${[...current.values()].reduce((a, b) => a + b, 0)} known, in ${current.size} files)`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
