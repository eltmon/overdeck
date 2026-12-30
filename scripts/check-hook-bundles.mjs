#!/usr/bin/env node
//
// check-hook-bundles.mjs — the hook bundles build, and import no package.
//
// Background: PAN-5879, PAN-5104 and PAN-6079. `record-cost-event.js` (and its
// siblings `overdeck-hook.cjs`, `semgrep-edit-hook.js`, `statusline.cjs`) are tsdown
// bundles of sync-sources/hooks/*.ts that every hook writer copies to
// ~/.overdeck/bin/, where no node_modules exist. Each bundle inlines a large
// slice of src/lib. They used to be committed, and a source change that did not
// rebuild them left the deployed cost hook stale for months (PAN-5879); a
// freshness compare then failed every later PR whenever two merges each rebuilt
// against their own base. Since PAN-6079 the bundles are build output:
// `npm run build` writes them to dist/hooks/, and nothing is committed.
//
// The rules:
//   1. Git tracks no sync-sources/hooks/*.js, *.cjs or *.d.ts. A merge that resolves a
//      modify/delete conflict by keeping an old bundle must `git rm` it.
//   2. The hooks build (into a temp dir, with the same tsdown config).
//   3. No emitted bundle keeps a bare import (ESM `import`/`export from`/
//      `import()`, or CommonJS `require`/`__require`, which tsdown keeps for a
//      require it cannot inline): a package specifier left in the output
//      cannot resolve at ~/.overdeck/bin/.
//   4. The hook program overdeck-hook.cjs holds at most 150 KB and never calls
//      fetch, so it starts fast enough for every tool call (PAN-8130).
//
// Wired into `npm run lint` as `lint:hook-bundles`, so CI's lint job runs it,
// and into `pan done` as the `hook-bundles` row of scripts/contract-gates.json.
//
// Usage: node scripts/check-hook-bundles.mjs

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const BUILTINS = new Set(builtinModules);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const HOOKS_DIR = join(ROOT, 'sync-sources', 'hooks');
const HOOK_PROGRAM = 'overdeck-hook.cjs';
const HOOK_PROGRAM_MAX_BYTES = 150 * 1024;

const isBare = (specifier) =>
  !specifier.startsWith('.') &&
  !specifier.startsWith('/') &&
  !specifier.startsWith('node:') &&
  !specifier.startsWith('bun:') &&
  !BUILTINS.has(specifier.split('/')[0]);

/** Package specifiers a bundle still imports; every one is unresolvable at ~/.overdeck/bin/. */
export function findBareImports(text) {
  const patterns = [
    /^\s*import\s[^;]*?\sfrom\s*["']([^"']+)["']/gm,
    /^\s*export\s[^;]*?\sfrom\s*["']([^"']+)["']/gm,
    /^\s*import\s*["']([^"']+)["']/gm,
    /\bimport\(\s*["']([^"']+)["']\s*\)/g,
    // PAN-6079: CommonJS requires tsdown could not inline stay as __require("pkg").
    /\b(?:__)?require\(\s*["']([^"']+)["']\s*\)/g,
  ];
  const found = new Set();
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) if (isBare(match[1])) found.add(match[1]);
  }
  return [...found].sort();
}

/**
 * Build the hook bundles into `outDir` with the hooks' own tsdown config.
 * Throws when tsdown is not installed.
 */
export function buildHookBundles(outDir) {
  const tsdownBin = join(ROOT, 'node_modules', 'tsdown', 'dist', 'run.mjs');
  if (!existsSync(tsdownBin)) {
    throw new Error(`hook-bundle check: ${tsdownBin} not found — run 'bun install' first.`);
  }
  const result = spawnSync(process.execPath, [tsdownBin, '--out-dir', outDir, '--log-level', 'error'], {
    cwd: HOOKS_DIR,
    encoding: 'utf8',
  });
  return { ok: result.status === 0, output: `${result.stdout ?? ''}${result.stderr ?? ''}` };
}

/**
 * Why the hook program would start too slowly (PAN-8130). It starts for every event of every
 * session: loading a large file and the built-in web client both cost more than the hook's work.
 */
export function checkHookProgram(text) {
  const problems = [];
  const bytes = Buffer.byteLength(text);
  if (bytes > HOOK_PROGRAM_MAX_BYTES) {
    problems.push(
      `${HOOK_PROGRAM} has ${bytes} bytes, and at most ${HOOK_PROGRAM_MAX_BYTES} are allowed — something large came in with an import; import a leaf file instead.`,
    );
  }
  if (/\bfetch\s*\(/.test(text)) {
    problems.push(`${HOOK_PROGRAM} calls fetch, which adds about 35 ms to every tool call — use post() of sync-sources/hooks/lib/http.ts.`);
  }
  return problems;
}

/** Problems with a fresh build directory; empty means every bundle is usable at ~/.overdeck/bin/. */
export function checkBuiltBundles(buildDir) {
  const problems = [];
  const bundles = readdirSync(buildDir).filter((name) => /\.c?js$/.test(name)).sort();
  if (bundles.length === 0) problems.push(`tsdown produced no bundles in ${buildDir}`);
  for (const name of bundles) {
    const text = readFileSync(join(buildDir, name), 'utf8');
    if (name === HOOK_PROGRAM) problems.push(...checkHookProgram(text));
    const bare = findBareImports(text);
    if (bare.length > 0) {
      problems.push(
        `sync-sources/hooks/${name} builds a bundle that imports ${bare.join(', ')}, which cannot resolve at ~/.overdeck/bin/ — bundle or alias it in sync-sources/hooks/tsdown.config.ts.`,
      );
    }
  }
  return problems;
}

/** One problem per hook bundle git still tracks (FR-18). */
export function checkTrackedBundles(trackedPaths) {
  return trackedPaths.map(
    (path) => `${path} is tracked by git, but hook bundles are build output in dist/hooks/ (PAN-6079) — git rm it.`,
  );
}

function trackedBundlePaths() {
  const result = spawnSync('git', ['ls-files', '--', 'sync-sources/hooks/*.js', 'sync-sources/hooks/*.cjs', 'sync-sources/hooks/*.d.ts'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  // No git (an installed package, a tarball): nothing can be tracked.
  if (result.error || result.status !== 0) return [];
  return result.stdout.split('\n').map((line) => line.trim()).filter(Boolean);
}

function main() {
  const problems = checkTrackedBundles(trackedBundlePaths());
  const buildDir = mkdtempSync(join(tmpdir(), 'hook-bundle-check-'));
  try {
    let build;
    try {
      build = buildHookBundles(buildDir);
    } catch (error) {
      console.error(`✖ ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
    if (!build.ok) {
      console.error(`✖ hook-bundle check: tsdown failed\n${build.output}`);
      process.exit(1);
    }
    problems.push(...checkBuiltBundles(buildDir));
    if (problems.length > 0) {
      for (const problem of problems) console.error(`✖ ${problem}`);
      process.exit(1);
    }
    console.log('✓ hook bundles build and import no packages');
  } finally {
    rmSync(buildDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
