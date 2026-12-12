#!/usr/bin/env node
// PAN-6444: reports (and optionally budgets) the dashboard's eager initial
// load — every asset index.html references via <script src>, <link
// rel="modulepreload" href> or <link rel="stylesheet" href>. Plain Node ESM,
// no dependencies, so it runs the same in CI as on a laptop.
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** The operand after `argv[i]` (`argv[i]`'s own flag), or exit 2 — missing at the end, or the next token is itself a flag, both count as no operand. */
function requireOperand(argv, i, flag) {
  const value = argv[i + 1];
  if (value === undefined || value.startsWith('--')) {
    console.error(`initialLoadReport: ${flag} requires a value`);
    process.exit(2);
  }
  return value;
}

function parseArgs(argv) {
  const args = { dist: null, forbid: [], forbidCss: [], maxBytes: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dist') args.dist = requireOperand(argv, i++, arg);
    else if (arg === '--forbid') args.forbid = requireOperand(argv, i++, arg).split(',').filter(Boolean);
    else if (arg === '--forbid-css') args.forbidCss = requireOperand(argv, i++, arg).split(',').filter(Boolean);
    else if (arg === '--max-bytes') args.maxBytes = Number(requireOperand(argv, i++, arg));
    else {
      console.error(`initialLoadReport: unknown argument ${arg}`);
      process.exit(2);
    }
  }
  if (args.maxBytes !== null && !Number.isFinite(args.maxBytes)) {
    console.error('initialLoadReport: --max-bytes requires a number');
    process.exit(2);
  }
  return args;
}

function collectEagerRelPaths(html) {
  const paths = new Set();
  for (const m of html.matchAll(/<script[^>]+src="([^"]+)"/g)) paths.add(m[1]);
  for (const m of html.matchAll(/<link[^>]+rel="modulepreload"[^>]+href="([^"]+)"/g)) paths.add(m[1]);
  for (const m of html.matchAll(/<link[^>]+rel="stylesheet"[^>]+href="([^"]+)"/g)) paths.add(m[1]);
  return [...paths];
}

function checkForbiddenPackages(assets, forbid, distDir) {
  let failed = false;
  for (const asset of assets) {
    if (!asset.rel.endsWith('.js')) continue;
    const mapFile = path.join(distDir, `${asset.rel.replace(/^\//, '')}.map`);
    if (!existsSync(mapFile)) {
      console.error(`initialLoadReport: no sourcemap for ${asset.rel}, --forbid cannot check it`);
      continue;
    }
    let sources;
    try {
      sources = JSON.parse(readFileSync(mapFile, 'utf8')).sources ?? [];
    } catch {
      console.error(`initialLoadReport: unreadable sourcemap for ${asset.rel}, --forbid cannot check it`);
      continue;
    }
    for (const pkg of forbid) {
      if (sources.some((s) => s.includes(`node_modules/${pkg}/`))) {
        console.log(`FORBIDDEN ${pkg} in ${asset.rel}`);
        failed = true;
      }
    }
  }
  return failed;
}

function checkForbiddenCss(assets, forbidCss, distDir) {
  let failed = false;
  for (const asset of assets) {
    if (!asset.rel.endsWith('.css')) continue;
    const css = readFileSync(path.join(distDir, asset.rel.replace(/^\//, '')), 'utf8');
    for (const sel of forbidCss) {
      if (css.includes(sel)) {
        console.log(`FORBIDDEN CSS ${sel} in ${asset.rel}`);
        failed = true;
      }
    }
  }
  return failed;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const distDir = args.dist
    ? path.resolve(args.dist)
    : fileURLToPath(new URL('../../../../dist/dashboard/public', import.meta.url));
  const indexPath = path.join(distDir, 'index.html');
  if (!existsSync(indexPath)) {
    console.error(`initialLoadReport: no index.html at ${indexPath}`);
    process.exit(2);
  }

  const html = readFileSync(indexPath, 'utf8');
  const assets = collectEagerRelPaths(html)
    .map((rel) => ({ rel, size: statSync(path.join(distDir, rel.replace(/^\//, ''))).size }))
    .sort((a, b) => b.size - a.size);

  for (const asset of assets) console.log(`${asset.size}  ${asset.rel}`);
  const total = assets.reduce((sum, asset) => sum + asset.size, 0);
  console.log(`eager assets: ${assets.length}  total: ${total} bytes`);

  let failed = false;
  if (args.forbid.length > 0) failed = checkForbiddenPackages(assets, args.forbid, distDir) || failed;
  if (args.forbidCss.length > 0) failed = checkForbiddenCss(assets, args.forbidCss, distDir) || failed;
  if (args.maxBytes !== null && total > args.maxBytes) {
    console.log(`OVER BUDGET ${total} > ${args.maxBytes}`);
    failed = true;
  }

  process.exit(failed ? 1 : 0);
}

main();
