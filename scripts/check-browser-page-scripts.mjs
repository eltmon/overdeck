#!/usr/bin/env node
//
// check-browser-page-scripts.mjs — the committed Design Mode page scripts in
// src/lib/browser/design/*.generated.ts must match a fresh
// `npm run build:browser-page-scripts` (PAN-6040, PRD D-3).
//
// The server injects these strings into browser tabs; the TypeScript they come
// from lives under src/dashboard/frontend/src/browser-page/. A source edit
// without a rebuild would ship the old in-page code while the tests, which read
// the source, pass. This check rebuilds every script into a temp directory and
// requires each generated file to equal its committed copy byte for byte;
// tsdown's minified IIFE output is byte-stable across runs (checkpoint CP-G),
// so no normalisation is applied.
//
// Wired into `npm run lint` as `lint:browser-page-scripts`, so CI's lint job
// runs it (same pattern as lint:hook-bundles).
//
// Usage: node scripts/check-browser-page-scripts.mjs

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { GENERATED_DIR, PAGE_SCRIPTS, buildPageScripts } from './build-browser-page-scripts.mjs';

const REBUILD_HINT = "run 'npm run build:browser-page-scripts' and commit the result";

/**
 * Compare freshly built generated files against the committed ones.
 * Returns human-readable problems; empty means fresh.
 */
export function comparePageScripts(committedDir, builtDir) {
  const problems = [];
  for (const { output } of PAGE_SCRIPTS) {
    const committedPath = join(committedDir, output);
    const built = readFileSync(join(builtDir, output), 'utf8');
    if (!existsSync(committedPath)) {
      problems.push(`src/lib/browser/design/${output} is missing — ${REBUILD_HINT}.`);
      continue;
    }
    if (readFileSync(committedPath, 'utf8') !== built) {
      problems.push(`src/lib/browser/design/${output} is stale — ${REBUILD_HINT}.`);
    }
  }
  return problems;
}

async function main() {
  const buildDir = mkdtempSync(join(tmpdir(), 'browser-page-scripts-check-'));
  try {
    await buildPageScripts(buildDir);
    const problems = comparePageScripts(GENERATED_DIR, buildDir);
    if (problems.length > 0) {
      for (const problem of problems) console.error(`✖ ${problem}`);
      process.exit(1);
    }
    console.log('✓ browser page scripts match a fresh build');
  } finally {
    rmSync(buildDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
