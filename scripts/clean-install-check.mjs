#!/usr/bin/env node
/**
 * PAN-7803: what a person sees who installs Overdeck. Installs the packed package for real into an empty project and
 * refuses each "deprecated" line, each package that refuses this Node (EBADENGINE, PAN-7824) and each critical or high
 * finding of `npm audit` that `clean-install-exceptions.json` does not name with a reason and a date. The same for the
 * packages that are built into the package (bundle-audit.mjs). It also refuses a package without one of the files of
 * `package-files.mjs`. An entry that matches nothing any more is refused too.
 *
 *   node scripts/clean-install-check.mjs --pack              this checkout: the build in dist/, and bun.lock
 *   node scripts/clean-install-check.mjs --tarball <file>    a packed package
 *   node scripts/clean-install-check.mjs --version 0.102.0   a published version
 *   … --start                                                and start what was installed; only on CI
 *
 * A lock file alone does not do: npm prints no "deprecated" line for it. Neither does this checkout: the `overrides` of
 * package.json do not reach the person who installs the package.
 *
 * PAN-7804: --pack also judges `bun audit` of the lock file, which holds the build tools and what goes into the page, the
 * desktop app and the phone app. A row with `"lockOnly": true` is for a build tool: only the lock file may have it.
 *
 * Exit code 0: clean. 1: something is refused. 2: it could not be measured.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { askRegistry, judgeBundle } from './bundle-audit.mjs';
import { bundledPackages, wrongCopies } from './bundled-packages.mjs';
import { startInstalled } from './clean-install-start.mjs';
import { REQUIRED } from './package-files.mjs';

const ROOT = resolve(fileURLToPath(import.meta.url), '../..');
const INSTALL_LIMIT_MS = 10 * 60_000;

/** A day of the calendar, written like 2027-01-03. */
function isDay(text) {
  const day = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().slice(0, 10) === text;
}

/**
 * `{ id, package, reason, date }`; `id` is `deprecated`, `engine` or the GHSA id of an advisory. A row is for what npm
 * installs, unless it says `"bundled": true` (built into dist) or `"lockOnly": true` (only in the lock file, never with
 * a user: it excuses nothing in the install or in dist). With `"until": "2027-01-03"` a row counts up to that day (UTC)
 * and no longer after it: the guard then refuses the finding again (PAN-7805).
 */
export function readExceptions(text, today = new Date().toISOString().slice(0, 10)) {
  const list = JSON.parse(text);
  for (const entry of list) {
    for (const field of ['id', 'package', 'reason', 'date']) {
      if (typeof entry[field] !== 'string' || entry[field].trim() === '') throw new Error(`An exception has no ${field}: ${JSON.stringify(entry)}`);
    }
    const marks = ['bundled', 'lockOnly'].filter((mark) => mark in entry);
    if (marks.length > 1 || marks.some((mark) => entry[mark] !== true)) throw new Error(`An exception is either bundled or lockOnly, and then the value is true: ${JSON.stringify(entry)}`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(entry.date)) throw new Error(`An exception has no date like 2026-12-28: ${JSON.stringify(entry)}`);
    if ('until' in entry && !isDay(entry.until)) throw new Error(`The end of an exception is no date like 2027-01-03: ${JSON.stringify(entry)}`);
  }
  return list.filter((entry) => !entry.until || today <= entry.until);
}

/** `found` by key against the rows that count here; `mayBeStale` says which of them must match something. */
function compare(found, rows, mayBeStale = () => true) {
  const keyOf = (entry) => `${entry.id} ${entry.package}`;
  const listed = new Set(rows.map(keyOf));
  return {
    refused: [...found].filter(([key]) => !listed.has(key)).map(([, text]) => text),
    accepted: [...found].filter(([key]) => listed.has(key)).map(([, text]) => text),
    stale: rows.filter((entry) => mayBeStale(entry) && !found.has(keyOf(entry))).map(keyOf),
  };
}

/** What an install printed and what `npm audit --json` found, against the list. Only a row without a mark counts here. */
export function judge({ log, audit, exceptions }) {
  const found = new Map();
  const engines = [...log.matchAll(/^npm warn EBADENGINE\s+package: '([^']+)',\s*\nnpm warn EBADENGINE\s+required: (.+?),?$/gim)];
  if (engines.length !== [...log.matchAll(/^npm warn EBADENGINE Unsupported engine/gim)].length) throw new Error('npm names a package that refuses this Node in a form that is not known');
  for (const [, spec, required] of engines) {
    const name = spec.slice(0, spec.lastIndexOf('@'));
    found.set(`engine ${name}`, `${spec} refuses Node ${process.versions.node}, it needs ${required}`);
  }
  for (const [, spec, text] of log.matchAll(/^npm warn deprecated (\S+?): (.*)$/gim)) {
    const name = spec.slice(0, spec.lastIndexOf('@'));
    found.set(`deprecated ${name}`, `${spec} is deprecated: ${text}`);
  }
  if (!audit?.vulnerabilities || audit.error) throw new Error('npm audit gave no result');
  for (const { via } of Object.values(audit.vulnerabilities)) {
    for (const advisory of via) {
      // A name instead of an advisory points to another entry of the same report.
      if (typeof advisory !== 'object' || !['high', 'critical'].includes(advisory.severity)) continue;
      const id = advisory.url.split('/').pop();
      found.set(`${id} ${advisory.name}`, `${advisory.name} ${advisory.range} (${advisory.severity}): ${advisory.title} ${advisory.url}`);
    }
  }
  return compare(found, exceptions.filter((entry) => !entry.bundled && !entry.lockOnly));
}

/**
 * What `bun audit --json` found in the lock file, `{ [package]: advisory[] }`, against the whole list. Only a lockOnly row
 * can be stale here: the clean install judges the others.
 */
export function judgeLock({ audit, exceptions }) {
  if (!audit || typeof audit !== 'object' || Array.isArray(audit) || !Object.values(audit).every(Array.isArray)) throw new Error('bun audit gave no result');
  const found = new Map();
  for (const [name, advisories] of Object.entries(audit)) {
    for (const { url, severity, title, vulnerable_versions: range } of advisories) {
      if (['high', 'critical'].includes(severity)) found.set(`${url.split('/').pop()} ${name}`, `${name} ${range} (${severity}): ${title} ${url}`);
    }
  }
  return compare(found, exceptions, (entry) => entry.lockOnly);
}

function run(command, args, cwd) {
  return new Promise((done, failed) => {
    const child = spawn(command, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], timeout: INSTALL_LIMIT_MS });
    let [stdout, stderr] = ['', ''];
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', failed);
    child.on('close', (code) => done({ code, stdout, stderr }));
  });
}

/** null when a tool printed no JSON; judge() and judgeLock() then say that there is no result. */
function parsed(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function pack(folder) {
  const packed = await run('npm', ['pack', '--ignore-scripts', '--pack-destination', folder], ROOT);
  const file = readdirSync(folder).find((name) => name.endsWith('.tgz'));
  if (packed.code !== 0 || !file) throw new Error(`npm pack failed:\n${packed.stderr.slice(-2000)}`);
  return join(folder, file);
}

async function main(args) {
  const valueOf = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  const exceptions = readExceptions(readFileSync(join(ROOT, 'scripts/clean-install-exceptions.json'), 'utf8'));
  const folder = mkdtempSync(join(tmpdir(), 'overdeck-clean-install-'));
  try {
    const [tarball, version] = [valueOf('--tarball'), valueOf('--version')];
    if (!tarball && !version && !args.includes('--pack')) throw new Error('Say --pack, --tarball <file> or --version <version>');
    if (args.includes('--start') && !process.env.CI) throw new Error('--start is only for CI: the server would work on the agents of this computer');
    const subject = tarball ? resolve(tarball) : version ? `@overdeck/core@${version}` : await pack(folder);
    writeFileSync(join(folder, 'package.json'), '{"name":"clean-install","version":"1.0.0","private":true}');
    const install = await run('npm', ['install', '--ignore-scripts', '--no-fund', '--no-audit', '--loglevel=warn', subject], folder);
    if (install.code !== 0) throw new Error(`npm install failed:\n${install.stderr.slice(-2000)}`);
    const audit = await run('npm', ['audit', '--json'], folder);
    const core = join(folder, 'node_modules/@overdeck/core');
    const clean = judge({ log: install.stderr + install.stdout, audit: parsed(audit.stdout), exceptions });
    const missing = REQUIRED.filter((name) => !existsSync(join(core, name)))
      .map((name) => `the package lacks ${name} ("A file is missing in the package")`);
    clean.refused.push(...missing);
    const packages = bundledPackages(join(core, 'dist'));
    const bundle = judgeBundle({ packages, answer: await askRegistry(packages), exceptions });
    clean.refused.push(...bundle.refused, ...wrongCopies(join(core, 'dist')));
    clean.accepted.push(...bundle.accepted);
    clean.stale.push(...bundle.stale);
    if (args.includes('--start')) {
      const home = join(folder, 'home');
      mkdirSync(home);
      const wrong = await startInstalled(core, home);
      clean.refused.push(...wrong);
      if (wrong.length === 0) console.log(`started  on Node ${process.versions.node}: the CLI, and the server with its page`);
    }
    const results = [[`Clean install on Node ${process.versions.node}, with ${packages.length} built-in packages`, 'npm ls', clean]];
    if (args.includes('--pack')) {
      // It exits with 1 when it finds something, so only its output counts.
      const lock = await run('bun', ['audit', '--json'], ROOT);
      results.push(['Lock file', 'bun why', judgeLock({ audit: parsed(lock.stdout), exceptions })]);
    }
    for (const [name, why, { refused, accepted, stale }] of results) {
      for (const text of accepted) console.log(`listed   ${text}`);
      for (const text of refused) console.error(`REFUSED  ${text}`);
      for (const text of stale) console.error(`STALE    ${text}: the list names it, and it is not there any more. Take it out of the list.`);
      console.log(`${name}: ${refused.length} refused, ${accepted.length} listed, ${stale.length} stale.`);
      if (refused.some((text) => !missing.includes(text))) console.error(`Replace or raise the package that brings it (${why} <package>), or name it in scripts/clean-install-exceptions.json with a reason and a date. See docs/RELEASING.md and docs/DEPENDENCIES.md.`);
    }
    return results.some(([, , { refused, stale }]) => refused.length + stale.length > 0) ? 1 : 0;
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => {
    console.error(`The clean install could not be measured: ${error.message}`);
    process.exitCode = 2;
  });
}
