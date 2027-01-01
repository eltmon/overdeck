#!/usr/bin/env node
// PAN-5486 W-1 (FR-1, NFR-2, NFR-3): every core version pin under integrations/ names one
// version. A pin is the core package name, an "@" and a semver, or the
// OVERDECK_CORE_VERSION:-<semver>} shell default. Placeholders such as "@<version>" and
// "@<pin>" are never pins, so they are never changed.
// PAN-6235 D-4: the script also stamps the "version" of the Claude Code and Codex plugin
// manifests, and PAN-6238 the Antigravity CLI manifest (VERSION_MANIFESTS); each such
// version counts as one pin.
// PAN-8413: the pins follow npm, not package.json, which names a version about two hours
// before npm has it. Writing asks npm (npm_config_registry, else the public registry) and
// writes the newest published version that is not newer than the root version.
// --check writes nothing and exits 1 when the pins differ, are newer than the root version,
// name a version npm does not list, when npm does not answer, or when no pin exists.
// --check --offline leaves npm out, for tests that must not need the network.
// --root <dir> runs against another repository root (tests).
// Plain Node without dependencies: the CI job that runs it installs nothing.
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const PUBLIC_REGISTRY = 'https://registry.npmjs.org/';
const PACKAGE_PATH = '@overdeck%2fcore';
const ASK_TRIES = 3;
const ASK_PAUSE_MS = 1000;
const ASK_LIMIT_MS = 10_000;

const SEMVER = String.raw`\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?`;
const VERSION_RE = new RegExp(`^${SEMVER}$`);
// Each replacer keeps every group but group 2, the version.
const PIN_PATTERNS = [
  { pattern: new RegExp(String.raw`(@overdeck\/core@)(${SEMVER})`, 'g'), replace: (v) => (_pin, prefix) => `${prefix}${v}` },
  { pattern: new RegExp(String.raw`(OVERDECK_CORE_VERSION:-)(${SEMVER})(\})`, 'g'), replace: (v) => (_pin, prefix, _found, suffix) => `${prefix}${v}${suffix}` },
];
// PAN-6235 D-4: Claude Code and Codex cache a plugin by its manifest version, so it follows the core version.
// PAN-6238 D-4: the Antigravity CLI manifest follows it too, so `agy plugin list` shows the connector version.
const VERSION_MANIFESTS = new Set([
  'integrations/claude-code/.claude-plugin/plugin.json',
  'integrations/codex/plugin.json',
  'integrations/antigravity/plugin.json',
]);
const MANIFEST_VERSION = {
  pattern: new RegExp(String.raw`("version"\s*:\s*")(${SEMVER})(")`, 'g'),
  replace: (v) => (_pin, prefix, _found, suffix) => `${prefix}${v}${suffix}`,
};
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', '.venv', 'venv', '__pycache__', '.pytest_cache', '.git']);
const SKIP_FILES = new Set(['package-lock.json']);

function parseArgs(argv) {
  let check = false;
  let offline = false;
  let root;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--check') {
      check = true;
    } else if (arg === '--offline') {
      offline = true;
    } else if (arg === '--root') {
      i += 1;
      if (i >= argv.length) return null;
      root = argv[i];
    } else {
      return null;
    }
  }
  // Writing without npm would write a version nobody can install.
  if (offline && !check) return null;
  return { check, offline, root };
}

async function listFiles(dir) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  const files = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) files.push(...(await listFiles(path)));
    } else if (entry.isFile() && !SKIP_FILES.has(entry.name)) {
      files.push(path);
    }
  }
  return files;
}

const lineOf = (text, index) => text.slice(0, index).split('\n').length;

/** Returns each pin found in text. */
function scan(text, patterns) {
  const pins = [];
  for (const { pattern } of patterns) {
    for (const match of text.matchAll(pattern)) {
      pins.push({ line: lineOf(text, match.index), found: match[2] });
    }
  }
  return pins;
}

function stamp(text, version, patterns) {
  let next = text;
  for (const { pattern, replace } of patterns) {
    next = next.replace(pattern, replace(version));
  }
  return next;
}

/** The versions the registry lists, in publish order. Throws after the last try. */
async function listedVersions() {
  const registry = process.env.npm_config_registry || PUBLIC_REGISTRY;
  const url = new URL(PACKAGE_PATH, registry.endsWith('/') ? registry : `${registry}/`);
  let failure;
  for (let attempt = 1; attempt <= ASK_TRIES; attempt += 1) {
    if (attempt > 1) await sleep(ASK_PAUSE_MS);
    try {
      const response = await fetch(url, {
        headers: { accept: 'application/vnd.npm.install-v1+json' },
        signal: AbortSignal.timeout(ASK_LIMIT_MS),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const { versions } = await response.json();
      if (typeof versions !== 'object' || versions === null) throw new Error('no versions in the answer');
      return Object.keys(versions);
    } catch (err) {
      failure = err;
    }
  }
  throw new Error(`npm did not answer (${url.href}): ${failure.message}`);
}

function parseVersion(version) {
  const dash = version.indexOf('-');
  const core = (dash < 0 ? version : version.slice(0, dash)).split('.').map(Number);
  const pre = dash < 0 ? [] : version.slice(dash + 1).split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part));
  return { core, pre };
}

/** Semver order; the same rule as isVersionNewer in @overdeck/contracts. */
function isNewer(candidate, current) {
  const a = parseVersion(candidate);
  const b = parseVersion(current);
  for (let i = 0; i < 3; i += 1) {
    if (a.core[i] !== b.core[i]) return a.core[i] > b.core[i];
  }
  if (a.pre.length === 0 || b.pre.length === 0) return b.pre.length > 0 && a.pre.length === 0;
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i += 1) {
    const x = a.pre[i];
    const y = b.pre[i];
    if (x === y) continue;
    if (x === undefined) return false;
    if (y === undefined) return true;
    if (typeof x !== typeof y) return typeof x === 'string';
    return x > y;
  }
  return false;
}

/** The newest listed version that is not newer than the root one. A stable root takes stable ones only. */
function newestNotNewer(root, listed) {
  const stableOnly = !root.includes('-');
  let newest = null;
  for (const candidate of listed) {
    if (!VERSION_RE.test(candidate) || (stableOnly && candidate.includes('-')) || isNewer(candidate, root)) continue;
    if (newest === null || isNewer(candidate, newest)) newest = candidate;
  }
  return newest;
}

/** The version most pins name; of two named equally often, the newer one. */
function commonVersion(results) {
  const counts = new Map();
  for (const { pins } of results) {
    for (const { found } of pins) counts.set(found, (counts.get(found) ?? 0) + 1);
  }
  return [...counts].sort(([a, n], [b, m]) => m - n || (isNewer(a, b) ? -1 : 1))[0]?.[0] ?? null;
}

async function readPins(root) {
  const results = [];
  for (const fullPath of (await listFiles(join(root, 'integrations'))).sort()) {
    const text = await readFile(fullPath, 'utf-8');
    const path = relative(root, fullPath).split(sep).join('/');
    const patterns = VERSION_MANIFESTS.has(path) ? [...PIN_PATTERNS, MANIFEST_VERSION] : PIN_PATTERNS;
    const pins = scan(text, patterns);
    if (pins.length > 0) {
      results.push({ fullPath, path, pins, text, patterns });
    }
  }
  return results;
}

async function check(results, rootVersion, offline) {
  const common = commonVersion(results);
  if (common === null) {
    console.error('✗ no core pins found under integrations/');
    return 1;
  }
  const listed = offline ? null : new Set(await listedVersions());
  let drift = false;
  for (const { path, pins } of results) {
    for (const { line, found } of pins) {
      let reason = null;
      if (isNewer(found, rootVersion)) reason = `newer than package.json ${rootVersion}`;
      else if (listed && !listed.has(found)) reason = 'which npm does not list';
      else if (found !== common) reason = `but the other pins name ${common}`;
      if (reason) {
        console.error(`✗ ${path}:${line} pins ${found}, ${reason}`);
        drift = true;
      }
    }
  }
  if (drift) {
    console.error('run: node integrations/shared/sync-core-pins.mjs');
    return 1;
  }
  const total = results.reduce((sum, { pins }) => sum + pins.length, 0);
  console.log(`✓ ${total} core pins match ${common}${offline ? ' (npm not asked)' : ''}`);
  return 0;
}

async function write(results, rootVersion) {
  const target = newestNotNewer(rootVersion, await listedVersions());
  if (target === null) {
    console.error(`✗ npm lists no version that is not newer than ${rootVersion}`);
    return 1;
  }
  let updated = 0;
  for (const { fullPath, path, text, patterns } of results) {
    const next = stamp(text, target, patterns);
    if (next !== text) {
      await writeFile(fullPath, next);
      console.log(`updated ${path}`);
      updated += 1;
    }
  }
  const total = results.reduce((sum, { pins }) => sum + pins.length, 0);
  const behind = target === rootVersion ? '' : ` (npm does not list ${rootVersion} yet)`;
  console.log(`core pins: ${total} at ${target}, ${updated} file(s) updated${behind}`);
  return 0;
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (!parsed) {
    console.error('usage: node integrations/shared/sync-core-pins.mjs [--check [--offline]] [--root <dir>]');
    return 2;
  }
  const root = parsed.root ?? fileURLToPath(new URL('../..', import.meta.url));
  const { version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf-8'));
  if (typeof version !== 'string' || !VERSION_RE.test(version)) {
    console.error(`✗ package.json version "${version}" is not a semver`);
    return 1;
  }
  const results = await readPins(root);
  try {
    return parsed.check ? await check(results, version, parsed.offline) : await write(results, version);
  } catch (err) {
    console.error(`✗ ${err.message}`);
    return 1;
  }
}

process.exitCode = await main();
