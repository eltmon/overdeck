import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// @ts-expect-error a plain script without types
import { judgeBundle } from '../../../scripts/bundle-audit.mjs';
import { BUILT_IN, CLI_ENTRIES, LICENSES, SERVER_ENTRIES, bundledPackages, writeLicenses, wrongCopies } from '../../../scripts/bundled-packages.mjs';

const region = (folder: string, name: string, file: string, up = '') => `// ${up}node_modules/.bun/${folder}/node_modules/${name}/${file}\nconst x = 1;\n`;
const EFFECT = region('effect@4.0.0-beta.73', 'effect', 'dist/Effect.js');

let root: string;
let dist: string;
const write = (path: string, text: string) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'bundled-packages-'));
  dist = join(root, 'dist');
  for (const name of Object.keys(CLI_ENTRIES)) write(`dist/${name}.js`, 'export {};\n');
  for (const name of Object.keys(SERVER_ENTRIES)) write(`dist/dashboard/${name}.js`, 'export {};\n');
  write('dist/index.js', `${EFFECT}${region('@octokit+core@7.0.8+0e8b80e5', '@octokit/core', 'dist/index.js')}// src/index.ts\n`);
  write('dist/dashboard/server.js', region('effect@4.0.0-beta.73', 'effect', 'dist/Effect.js', '../../../'));
});
afterEach(() => { rmSync(root, { recursive: true }); });

describe('bundledPackages', () => {
  it('reads name and version of each package once, from the files that an entry point loads', () => {
    write('dist/dashboard/public/page.js', region('page@1.0.0', 'page', 'index.js'));
    write('dist/dashboard/server-old.js', region('old@1.0.0', 'old', 'index.js'));
    write('dist/cli/index.js', "await import('../other.js');\n");
    write('dist/other.js', region('effect@4.0.0-beta.73', 'effect', 'dist/Layer.js'));
    expect(bundledPackages(dist).map((one) => `${one.name} ${one.version}`)).toEqual(['@octokit/core 7.0.8', 'effect 4.0.0-beta.73']);
  });

  it('reads the comment of the older bundler too, so a published release can still be checked', () => {
    write('dist/cli/index.js', '//#region node_modules/.bun/older@2.0.0/node_modules/older/index.js\n//#endregion\n');
    expect(bundledPackages(dist).map((one) => `${one.name} ${one.version}`)).toContain('older 2.0.0');
  });

  it('is an error when a version is missing, nothing says what is built in, or an entry point is not there', () => {
    write('dist/acp-host.js', '// node_modules/plain/index.js\n');
    expect(() => bundledPackages(dist)).toThrow('without its version');
    for (const file of ['acp-host.js', 'index.js', 'dashboard/server.js']) write(`dist/${file}`, 'export {};');
    expect(() => bundledPackages(dist)).toThrow('says what it holds');
    rmSync(join(dist, 'dashboard/deacon.js'));
    expect(() => bundledPackages(dist)).toThrow('dashboard/deacon.js is not there');
  });

  it('takes in effect and PostHog with all their parts, and nothing that only starts like them', () => {
    for (const id of ['effect', 'effect/unstable/http', '@effect/platform-node/NodeRuntime', 'posthog-node', '@posthog/core']) expect(BUILT_IN.test(id), id).toBe(true);
    for (const id of ['effect-acp', 'effect-acp/client', 'posthog-js', './effect', '@effectful/x']) expect(BUILT_IN.test(id), id).toBe(false);
  });
});

describe('wrongCopies', () => {
  it('is content with one effect in each of the two bundles, also with a file of an older build beside them', () => {
    write('dist/dashboard/server-old.js', EFFECT);
    expect(wrongCopies(dist)).toEqual([]);
  });

  it('names a second copy, a missing one, and a file that loads from the other bundle', () => {
    write('dist/chunk.js', EFFECT);
    write('dist/acp-host.js', "import './chunk.js';\n");
    write('dist/dashboard/server.js', "import { x } from '../chunk.js';\n");
    write('dist/dashboard/deacon.js', EFFECT);
    expect(wrongCopies(dist)).toEqual([
      'the rest of dist has 2 copies of effect instead of one: chunk.js, index.js',
      'dist/dashboard loads files of the other bundle, which has an effect of its own: chunk.js',
      'dist/dashboard has 2 copies of effect instead of one: chunk.js, dashboard/deacon.js',
    ]);
    write('dist/dashboard/server.js', 'export {};');
    write('dist/dashboard/deacon.js', 'export {};');
    expect(wrongCopies(dist)).toContain('dist/dashboard has 0 copies of effect instead of one');
  });
});

describe('writeLicenses', () => {
  const pack = (folder: string, name: string, manifest: object, license?: string) => {
    write(`node_modules/.bun/${folder}/node_modules/${name}/package.json`, JSON.stringify(manifest));
    if (license) write(`node_modules/.bun/${folder}/node_modules/${name}/LICENSE.md`, license);
  };

  it('writes name, version, licence and text of each package, with the standard text when it brings none', () => {
    write('licenses/Apache-2.0.txt', 'Apache License, the whole text');
    pack('effect@4.0.0-beta.73', 'effect', { license: 'MIT' }, 'MIT License, Copyright the authors');
    pack('@octokit+core@7.0.8+0e8b80e5', '@octokit/core', { license: 'Apache-2.0', author: { name: 'Somebody' } });
    expect(writeLicenses(root, dist)).toBe(2);
    const text = readFileSync(join(dist, LICENSES), 'utf8');
    expect(text).toContain('effect 4.0.0-beta.73\nLicence: MIT\n\nMIT License, Copyright the authors');
    expect(text).toContain('@octokit/core 7.0.8\nLicence: Apache-2.0\n\nThe package brings no licence file, so this is the text of the licence that it names.\nCopyright (c) Somebody\n\nApache License, the whole text');
  });

  it('refuses a package without a text, whether it names a licence or not', () => {
    pack('@octokit+core@7.0.8+0e8b80e5', '@octokit/core', { license: 'MIT' }, 'MIT License');
    pack('effect@4.0.0-beta.73', 'effect', {});
    expect(() => writeLicenses(root, dist)).toThrow('effect@4.0.0-beta.73 is built in without a licence text (licence: none named)');
    pack('effect@4.0.0-beta.73', 'effect', { license: 'BlueOak-1.0.0' });
    expect(() => writeLicenses(root, dist)).toThrow('(licence: BlueOak-1.0.0)');
  });
});

describe('judgeBundle', () => {
  const packages = [{ name: 'toml', version: '4.3.0' }];
  const answer = { toml: [{ url: 'https://github.com/advisories/GHSA-aaaa', severity: 'critical', title: 'a flaw', vulnerable_versions: '<=5.0.0' }] };
  const row = { id: 'GHSA-aaaa', package: 'toml', reason: 'why', date: '2026-12-28' };

  it('is satisfied only by a row for what is built in, never by one for the install or the lock file', () => {
    for (const exceptions of [[], [row], [{ ...row, lockOnly: true }]]) {
      expect(judgeBundle({ packages, answer, exceptions })).toEqual({ refused: [expect.stringContaining('toml 4.3.0, built in, is in <=5.0.0 (critical)')], accepted: [], stale: [] });
    }
    const exceptions = [{ ...row, bundled: true }];
    expect(judgeBundle({ packages, answer, exceptions })).toMatchObject({ refused: [], accepted: [expect.stringContaining('toml 4.3.0')] });
    expect(judgeBundle({ packages, answer: {}, exceptions }).stale).toEqual(['GHSA-aaaa toml (bundled)']);
  });

  it('takes no other answer for a clean one', () => {
    for (const other of [null, [], 'x', { error: 'E' }, { toml: [{}] }]) expect(() => judgeBundle({ packages, answer: other, exceptions: [] })).toThrow('no result');
  });
});
