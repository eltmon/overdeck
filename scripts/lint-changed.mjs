#!/usr/bin/env node
// lint-changed.mjs — PAN-6447: run the `lint` script's cheap steps against
// files changed since a base ref, instead of the whole repository.
//
// ESLint itself runs only on changed src/*.{js,ts,tsx} files, via the first
// lint step's own flags, unless a changed eslint.config.js,
// eslint-any-allowlist.json or eslint-react-compiler-allowlist.json forces
// the original whole-tree invocation (an allowlist or config edit can affect
// files that did not themselves change).
//
// Three steps stay full-tree-only no matter what changed, because each one
// dominates a per-item wall clock on its own: lint:effect-diagnostics (a
// full tsc pass), lint:skills and lint:slash-commands (per-file grep spawns
// over every skill/slash-command). They run once, in the verification gate's
// full `npm run lint`, never per item.
//
// Base ref: $LINT_CHANGED_BASE, defaulting to origin/main. Never fetches: an
// unresolvable base ref or an unreachable merge base is an error, not a
// trigger to fetch.
//
//   node scripts/lint-changed.mjs           # run the plan
//   node scripts/lint-changed.mjs --list    # print the plan, run nothing

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const FULL_ONLY_STEPS = {
  'npm run lint:effect-diagnostics': 'full-tree tsc pass; too slow for a per-item run',
  'npm run lint:skills': 'per-file grep spawns over every skill; too slow for a per-item run',
  'npm run lint:slash-commands': 'per-file grep spawns over every slash command; too slow for a per-item run',
};

const TRIGGER_FILES = ['eslint.config.js', 'eslint-any-allowlist.json', 'eslint-react-compiler-allowlist.json', 'eslint-a11y-allowlist.json'];

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const packageScripts = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')).scripts;
const lintScript = packageScripts.lint;
const steps = lintScript
  .split('&&')
  .map((step) => step.trim())
  .filter(Boolean);
const [eslintStepTemplate, ...restSteps] = steps;

if (!eslintStepTemplate?.startsWith('eslint src/')) {
  console.error('lint-changed: the lint script\'s first step no longer starts with "eslint src/"; update lint-changed.mjs.');
  process.exit(1);
}

for (const step of Object.keys(FULL_ONLY_STEPS)) {
  if (!restSteps.includes(step)) {
    console.error(`lint-changed: "${step}" is no longer in the lint script; update FULL_ONLY_STEPS.`);
    process.exit(1);
  }
}

const listOnly = process.argv.includes('--list');

function git(args) {
  return spawnSync('git', args, { encoding: 'utf8' });
}

const base = process.env.LINT_CHANGED_BASE || 'origin/main';

const verify = git(['rev-parse', '--verify', `${base}^{commit}`]);
if (verify.status !== 0) {
  console.error(`lint-changed: cannot resolve base ref ${base}`);
  process.exit(2);
}

const mergeBaseResult = git(['merge-base', base, 'HEAD']);
if (mergeBaseResult.status !== 0) {
  console.error(`lint-changed: cannot compute the merge base of ${base} and HEAD`);
  process.exit(2);
}
const mergeBase = mergeBaseResult.stdout.trim();

function linesOf(output) {
  return output
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

const trackedChanged = linesOf(git(['diff', '--name-only', '--diff-filter=d', mergeBase]).stdout);
const untracked = linesOf(git(['ls-files', '--others', '--exclude-standard']).stdout);
const changed = [...new Set([...trackedChanged, ...untracked])];

const forceFullEslint = changed.some((file) => TRIGGER_FILES.includes(file));

const eslintFiles = changed.filter(
  (file) =>
    /^src\/.*\.(js|ts|tsx)$/.test(file) &&
    !file.includes('node_modules/') &&
    !file.includes('/dist/') &&
    !/^src\/lib\/caveman\/[^/]*\.js$/.test(file) &&
    existsSync(file),
);

// `eslintArgs` is what actually runs (an argument array, never a shell
// string, so a changed path can never be split or reinterpreted by a shell).
// `eslintDisplay` is only the human-readable line for `--list` and the `$ …`
// echo before running it.
let eslintDisplay = null;
let eslintArgs = null;
if (forceFullEslint) {
  eslintDisplay = eslintStepTemplate;
  eslintArgs = eslintStepTemplate.split(/\s+/).slice(1);
} else if (eslintFiles.length > 0) {
  const flags = eslintStepTemplate.split(/\s+/).slice(2);
  eslintDisplay = ['eslint', ...eslintFiles, ...flags].join(' ');
  eslintArgs = [...flags, '--', ...eslintFiles];
}

const planLines = [eslintDisplay ?? 'eslint: no changed src/ files; skipped'];
for (const step of restSteps) {
  planLines.push(step in FULL_ONLY_STEPS ? `skip ${step}: ${FULL_ONLY_STEPS[step]}` : `run: ${step}`);
}

if (listOnly) {
  for (const line of planLines) console.log(line);
  process.exit(0);
}

// `npm run` puts node_modules/.bin on PATH; a bare `eslint ...` step needs it too.
const binDir = join(repoRoot, 'node_modules', '.bin');
const env = { ...process.env, PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}` };

/** Runs a package.json command. One without shell syntax needs no shell process around it. */
function runCommand(command) {
  if (!/^[\w@%+=:,./ -]+$/.test(command)) return spawnSync(command, { shell: true, stdio: 'inherit', env });
  const words = command.split(' ').filter(Boolean);
  const programAt = words.findIndex((word) => !/^\w+=/.test(word));
  const assigned = Object.fromEntries(words.slice(0, programAt).map((word) => word.split(/=(.*)/s).slice(0, 2)));
  const [program, ...args] = words.slice(programAt);
  return spawnSync(program, args, { stdio: 'inherit', env: { ...env, ...assigned } });
}

if (eslintArgs) {
  console.log(`\n$ ${eslintDisplay}`);
  const result = spawnSync('eslint', eslintArgs, { stdio: 'inherit', env });
  if (result.status !== 0) process.exit(result.status ?? 1);
} else {
  console.log('eslint: no changed src/ files; skipped');
}

for (const step of restSteps) {
  if (step in FULL_ONLY_STEPS) {
    console.log(`skip ${step}: ${FULL_ONLY_STEPS[step]}`);
    continue;
  }
  console.log(`\n$ ${step}`);
  // `npm run <name>` starts npm only to look the command up in package.json;
  // run the command itself (PAN-7178).
  const name = /^npm run (\S+)$/.exec(step)?.[1];
  const hasHook = `pre${name}` in packageScripts || `post${name}` in packageScripts;
  const command = (!hasHook && packageScripts[name]) || step;
  const result = runCommand(command);
  if (result.error) console.error(`lint-changed: cannot start "${command}": ${result.error.message}`);
  if (result.status !== 0) process.exit(result.status ?? 1);
}
