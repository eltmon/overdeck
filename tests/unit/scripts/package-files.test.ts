import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// @ts-expect-error a plain script without types
import { HOOK_BUNDLES, REQUIRED, missingFiles } from '../../../scripts/package-files.mjs';
import { HOOK_BUNDLE_NAMES } from '../../../src/lib/claude-hooks-registration.js';

const ROOT = resolve(import.meta.dirname, '../../..');
let folder: string;
const write = (path: string) => {
  mkdirSync(dirname(join(folder, path)), { recursive: true });
  writeFileSync(join(folder, path), 'x');
};
beforeEach(() => { folder = mkdtempSync(join(tmpdir(), 'package-files-')); });
afterEach(() => { rmSync(folder, { recursive: true, force: true }); });

describe('the files that must be in the package (PAN-7828)', () => {
  const check = (names: string[]) => {
    rmSync(join(folder, 'package'), { recursive: true, force: true });
    for (const name of names) write(`package/${name}`);
    execFileSync('tar', ['-czf', 'core.tgz', 'package'], { cwd: folder });
    const { status, stdout, stderr } = spawnSync(process.execPath, [join(ROOT, 'scripts/package-files.mjs'), join(folder, 'core.tgz')], { encoding: 'utf8' });
    return { status, output: stdout + stderr };
  };

  it('accepts a complete package and refuses one without the hook bundles by name', () => {
    expect(check(REQUIRED).status).toBe(0);
    const red = check(REQUIRED.filter((name: string) => !name.startsWith('dist/hooks/')));
    expect(red.status).toBe(1);
    for (const name of HOOK_BUNDLE_NAMES) expect(red.output).toContain(`lacks dist/hooks/${name}`);
  });

  it('is red, and never green, without a tarball that can be read', () => {
    write('no.tgz');
    for (const args of [[], [join(folder, 'no.tgz')], [join(folder, 'none.tgz')]]) {
      expect(spawnSync(process.execPath, [join(ROOT, 'scripts/package-files.mjs'), ...args]).status).toBe(1);
    }
  });

  it('knows every hook bundle that Overdeck installs', () => {
    expect([...HOOK_BUNDLES].sort()).toEqual(HOOK_BUNDLE_NAMES.map((name) => `dist/hooks/${name}`).sort());
  });

  it('is in the desktop package of npm too, although its .npmignore leaves dist/ out', () => {
    for (const name of ['package.json', '.npmignore']) copyFileSync(join(ROOT, 'apps/desktop', name), join(folder, name));
    for (const name of [...HOOK_BUNDLES, 'dist/Overdeck.AppImage']) write(name);
    // npm 12 gives an object with the name of the package as key, npm 11 a list.
    const [{ files }] = Object.values<{ files: Array<{ path: string }> }>(JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: folder, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })));
    const names = files.map((file) => file.path);
    expect(missingFiles(names, HOOK_BUNDLES)).toEqual([]);
    expect(names).not.toContain('dist/Overdeck.AppImage');
  });
});
