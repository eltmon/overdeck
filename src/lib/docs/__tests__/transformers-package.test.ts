/** PAN-7650: the package for local embeddings comes on first use, without install scripts. */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { packageRoot } from '../../paths.js';
import { loadTransformers, TRANSFORMERS_VERSION, type TransformersDeps } from '../transformers-package.js';

type RunNpm = NonNullable<TransformersDeps['runNpm']>;

const PACKAGE = '@huggingface/transformers';

let root: string;
let home: string;
let from: string;
let parent: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pan-7650-'));
  home = join(root, 'home');
  from = join(root, 'overdeck', 'dist', 'index.js');
  parent = join(home, 'tools', 'transformers');
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

/** A small CommonJS package whose pipeline answers `name`. */
function writePackage(dir: string, name: string, source = `exports.pipeline = async () => ${JSON.stringify(name)};`): void {
  const folder = join(dir, 'node_modules', PACKAGE);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'package.json'), JSON.stringify({ name: PACKAGE, main: './index.cjs' }));
  writeFileSync(join(folder, 'index.cjs'), source);
}

const prefixOf = (args: readonly string[]): string => args[args.indexOf('--prefix') + 1]!;
const npmWrites = (name: string) => vi.fn<RunNpm>(async (args) => writePackage(prefixOf(args), name));
const load = async (runNpm: RunNpm) => (await loadTransformers({ home, from, runNpm })).pipeline('feature-extraction', 'model');

describe('loadTransformers', () => {
  it('uses the copy beside Overdeck without npm', async () => {
    writePackage(join(root, 'overdeck'), 'beside');
    const runNpm = npmWrites('fetched');
    await expect(load(runNpm)).resolves.toBe('beside');
    expect(runNpm).not.toHaveBeenCalled();
    expect(existsSync(home)).toBe(false);
  });

  it('fetches the exact version once, without install scripts, and then loads it without npm', async () => {
    const runNpm = vi.fn<RunNpm>(async (args) => {
      expect(readFileSync(join(prefixOf(args), 'package.json'), 'utf8')).toBe('{"private":true}\n');
      writePackage(prefixOf(args), 'fetched');
    });
    await expect(load(runNpm)).resolves.toBe('fetched');
    await expect(load(runNpm)).resolves.toBe('fetched');

    expect(runNpm).toHaveBeenCalledTimes(1);
    const args = runNpm.mock.calls[0]![0];
    expect(args).toEqual([
      'install', '--prefix', prefixOf(args), '--ignore-scripts', '--no-fund', '--no-audit', '--loglevel=error', `${PACKAGE}@${TRANSFORMERS_VERSION}`,
    ]);
    expect(prefixOf(args).startsWith(join(parent, `.${TRANSFORMERS_VERSION}-`))).toBe(true);
    expect(readdirSync(parent)).toEqual([TRANSFORMERS_VERSION]);
    expect(console.error).toHaveBeenCalledTimes(1);
  });

  it('takes no copy from a folder above the tools folder', async () => {
    writePackage(home, 'foreign');
    await expect(load(npmWrites('fetched'))).resolves.toBe('fetched');
  });

  it('keeps the folder of a faster process', async () => {
    const runNpm = vi.fn<RunNpm>(async (args) => {
      writePackage(prefixOf(args), 'slower');
      writePackage(join(parent, TRANSFORMERS_VERSION), 'faster');
    });
    await expect(load(runNpm)).resolves.toBe('faster');
    expect(readdirSync(parent)).toEqual([TRANSFORMERS_VERSION]);
  });

  it('names the package, its version and the reason of npm, leaves nothing behind, and can be tried again', async () => {
    const offline = vi.fn<RunNpm>(async () => { throw new Error('network request to https://registry.npmjs.org failed'); });
    await expect(load(offline)).rejects.toThrow(
      `Overdeck could not get ${PACKAGE} ${TRANSFORMERS_VERSION}, which local embeddings need: network request to https://registry.npmjs.org failed`,
    );
    expect(readdirSync(parent)).toEqual([]);
    await expect(load(npmWrites('fetched'))).resolves.toBe('fetched');
  });

  it('fails when npm ends well without the package', async () => {
    await expect(load(async () => undefined)).rejects.toThrow('npm finished, but the package is not there.');
    expect(readdirSync(parent)).toEqual([]);
  });

  it('removes a staging folder older than an hour and keeps a fresh one', async () => {
    const old = join(parent, `.${TRANSFORMERS_VERSION}-0123456789ab`);
    const fresh = `.${TRANSFORMERS_VERSION}-ba9876543210`;
    mkdirSync(join(old, 'node_modules'), { recursive: true });
    mkdirSync(join(parent, fresh));
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60_000);
    utimesSync(old, twoHoursAgo, twoHoursAgo);
    await load(npmWrites('fetched'));
    expect(readdirSync(parent).sort()).toEqual([fresh, TRANSFORMERS_VERSION].sort());
  });

  it('does not fetch over a package that is there but does not load', async () => {
    writePackage(join(parent, TRANSFORMERS_VERSION), 'broken', 'require("./missing.node");');
    const runNpm = npmWrites('fetched');
    await expect(load(runNpm)).rejects.toThrow(/@huggingface\/transformers is at .*, but it does not load: Cannot find module/);
    expect(runNpm).not.toHaveBeenCalled();
  });
});

it('package.json has the package only in devDependencies, at the version that is fetched', () => {
  const manifest = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')) as Record<string, Record<string, string> | undefined>;
  const fields = ['dependencies', 'optionalDependencies', 'peerDependencies', 'devDependencies'].filter((field) => manifest[field]?.[PACKAGE]);
  expect(fields).toEqual(['devDependencies']);
  expect(manifest.devDependencies?.[PACKAGE]).toBe(TRANSFORMERS_VERSION);
});
