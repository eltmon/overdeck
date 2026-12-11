#!/usr/bin/env node
//
// check-hook-bundles.mjs — the committed hook bundles in sync-sources/hooks/
// must match a fresh `npm run build:scripts`.
//
// Background: PAN-5879 and PAN-5104. `record-cost-event.js` (and its siblings
// `gh-issue-trailer-hook.js`, `semgrep-edit-hook.js`) are tsdown bundles that
// are committed, because `pan sync` copies them to ~/.overdeck/bin/, where no
// node_modules exist. Each bundle inlines a large slice of src/lib. The
// pre-push guard (scripts/guard-hook-bundle-freshness.sh, PAN-2699) only asks
// for a rebuild when a hook's own .ts file changes, so a change to inlined
// src/lib code never refreshed the bundle: the cost hook kept checking for the
// dropped `agents` table and stopped recording Claude Code costs for 2.5 months
// (PAN-5879), and it priced Fable 5.1/5.2 as Fable 5 (PAN-5104).
//
// The rule: rebuild the hooks into a temp directory with the same tsdown
// config, then require every emitted .js and .d.ts to equal its committed copy.
// tsdown output is byte-stable across runs and independent of the output
// directory. The only normalisation is in `//#region` comments, which name
// bundled files by their node_modules path; that path depends on the package
// manager's install layout (Bun's isolated store vs a hoisted tree), not on
// the code, so it is collapsed to `node_modules/<pkg>/`.
//
// A second rule: a bundle must not import any package. A bare specifier left
// in the output cannot resolve at ~/.overdeck/bin/. This is how a missing
// `@overdeck/contracts` alias would show up.
//
// Wired into `npm run lint` as `lint:hook-bundles`, so CI's lint job runs it,
// and into `pan done` as the `hook-bundles` row of scripts/contract-gates.json
// (PAN-6419), so a stale bundle is refused before it is pushed.
//
// Usage: node scripts/check-hook-bundles.mjs

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const BUILTINS = new Set(builtinModules);
const REBUILD_HINT = "run 'npm run build:scripts' and commit the result (PAN-5879)";

/** Collapse install-layout paths in `//#region` comments; leave code untouched. */
export function normalizeBundle(text) {
  return text.replace(/^(\/\/#region .*)$/gm, (line) =>
    line.replace(/node_modules\/\.(?:bun|pnpm)\/[^/]+\/node_modules\//g, 'node_modules/'),
  );
}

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
  ];
  const found = new Set();
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) if (isBare(match[1])) found.add(match[1]);
  }
  return [...found].sort();
}

/** First differing line, 1-based, for the failure message. */
function firstDifference(a, b) {
  const left = a.split('\n');
  const right = b.split('\n');
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    if (left[i] !== right[i]) return { line: i + 1, committed: left[i] ?? '<end of file>', built: right[i] ?? '<end of file>' };
  }
  return null;
}

/**
 * Compare a fresh build directory against the committed hooks directory.
 * Returns a list of human-readable problems; empty means fresh.
 */
export function compareHookBundles(hooksDir, buildDir) {
  const problems = [];
  const outputs = readdirSync(buildDir).filter((name) => name.endsWith('.js') || name.endsWith('.d.ts')).sort();
  if (outputs.length === 0) problems.push(`tsdown produced no bundles in ${buildDir}`);
  for (const name of outputs) {
    const built = normalizeBundle(readFileSync(join(buildDir, name), 'utf8'));
    const committedPath = join(hooksDir, name);
    if (!existsSync(committedPath)) {
      problems.push(`sync-sources/hooks/${name} is missing — ${REBUILD_HINT}.`);
      continue;
    }
    const committed = normalizeBundle(readFileSync(committedPath, 'utf8'));
    if (committed !== built) {
      const diff = firstDifference(committed, built);
      problems.push(
        `sync-sources/hooks/${name} is stale — ${REBUILD_HINT}.` +
          (diff ? `\n    first difference at line ${diff.line}:\n    committed: ${diff.committed.slice(0, 160)}\n    rebuilt:   ${diff.built.slice(0, 160)}` : ''),
      );
    }
    if (name.endsWith('.js')) {
      const bare = findBareImports(built);
      if (bare.length > 0) {
        problems.push(
          `sync-sources/hooks/${name} imports ${bare.join(', ')}, which cannot resolve at ~/.overdeck/bin/ — bundle or alias it in sync-sources/hooks/tsdown.config.ts.`,
        );
      }
    }
  }
  return problems;
}

function main() {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const hooksDir = join(root, 'sync-sources', 'hooks');
  const tsdownBin = join(root, 'node_modules', 'tsdown', 'dist', 'run.mjs');
  if (!existsSync(tsdownBin)) {
    console.error(`✖ hook-bundle check: ${tsdownBin} not found — run 'bun install' first.`);
    process.exit(1);
  }
  const buildDir = mkdtempSync(join(tmpdir(), 'hook-bundle-check-'));
  try {
    const result = spawnSync(process.execPath, [tsdownBin, '--out-dir', buildDir, '--log-level', 'error'], {
      cwd: hooksDir,
      encoding: 'utf8',
    });
    if (result.status !== 0) {
      console.error(`✖ hook-bundle check: tsdown failed (exit ${result.status})\n${result.stdout}${result.stderr}`);
      process.exit(1);
    }
    const problems = compareHookBundles(hooksDir, buildDir);
    if (problems.length > 0) {
      for (const problem of problems) console.error(`✖ ${problem}`);
      process.exit(1);
    }
    console.log('✓ hook bundles match a fresh build');
  } finally {
    rmSync(buildDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
