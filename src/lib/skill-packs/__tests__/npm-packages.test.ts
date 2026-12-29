/** PAN-7837 WI-4: the reader of skills in installed npm packages, against hand-written packages in a temp project. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { readPackManifest } from '../adapters.js';
import { PACKAGE_SKILLS_MAX_BYTES, PACKAGE_SKILLS_MAX_FILES, readInstalledPackageSkills, snapshotPackageSkills } from '../npm-packages.js';

let root: string;
let outside: string;

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function manifest(dir: string, fields: Record<string, unknown>): void {
  write(join(root, dir, 'package.json'), JSON.stringify(fields));
}

const deps = (...names: string[]) => Object.fromEntries(names.map((name) => [name, '*']));

/** An installed package at `<at>/node_modules/<name>` with the given skill directories. */
function install(name: string, skills: string[], opts: { at?: string; version?: string; dependencies?: string[]; text?: string } = {}): string {
  const dir = join(root, opts.at ?? '', 'node_modules', name);
  write(join(dir, 'package.json'), JSON.stringify({
    name, version: opts.version ?? '1.0.0', license: 'MIT', dependencies: deps(...(opts.dependencies ?? [])),
  }));
  for (const skill of skills) write(join(dir, 'skills', skill, 'SKILL.md'), `---\nname: upstream-name\ndescription: About ${skill}\n---\n${opts.text ?? 'Text.'}\n`);
  return dir;
}

const names = (rows: Array<{ name: string }>) => rows.map((row) => row.name);

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'npm-skills-')));
  outside = realpathSync(mkdtempSync(join(tmpdir(), 'npm-skills-out-')));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

describe('readInstalledPackageSkills', () => {
  it('reads named packages only, with version, licence and skill names', async () => {
    manifest('', { dependencies: deps('@acme/router'), devDependencies: deps('@acme/plain', '@acme/absent', 'other') });
    install('@acme/router', ['router', 'lifecycle/migrate'], { version: '2.1.0' });
    install('@acme/plain', []);
    install('@acme/unnamed', ['unnamed']);
    install('other', ['other']);
    const found = await readInstalledPackageSkills(root, ['@acme/*']);
    expect(found.packages).toMatchObject([{ name: '@acme/router', version: '2.1.0', license: 'MIT', skills: ['router-migrate', 'router'] }]);
    expect(names(found.withoutSkills)).toEqual(['@acme/plain']);
    expect(found.notInstalled).toEqual(['@acme/absent']);
    expect(found.refused).toEqual([]);
    expect(found.hash).toMatch(/^[0-9a-f]{40}$/);
    expect(names((await readInstalledPackageSkills(root)).packages)).toEqual(['@acme/router', 'other']);
    expect((await readInstalledPackageSkills(root, ['@acme/absent'])).hash).toBeNull();
  });

  it('finds manifests of npm and pnpm workspaces and of child directories', async () => {
    manifest('', { workspaces: { packages: ['apps/*', 'tools/one', '../escape'] } });
    write(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - libs/*\n');
    manifest('apps/web', { dependencies: deps('@acme/a') });
    manifest('tools/one', { optionalDependencies: deps('@acme/b') });
    manifest('libs/ui', { peerDependencies: deps('@acme/c') });
    manifest('child', { dependencies: deps('@acme/d') });
    install('@acme/a', ['a'], { at: 'apps/web' });
    for (const name of ['b', 'c']) install(`@acme/${name}`, [name]);
    install('@acme/d', ['d'], { at: 'child' });
    expect(names((await readInstalledPackageSkills(root)).packages)).toEqual(['@acme/a', '@acme/b', '@acme/c', '@acme/d']);
  });

  it('follows a pnpm store link and refuses a linked local package and one outside the project', async () => {
    manifest('', { dependencies: deps('stored', 'local', 'away') });
    const stored = install('stored', ['stored'], { at: 'node_modules/.pnpm/stored@1.0.0' });
    symlinkSync(stored, join(root, 'node_modules', 'stored'));
    write(join(root, 'packages/local/package.json'), '{"name":"local"}');
    write(join(root, 'packages/local/skills/x/SKILL.md'), 'x');
    symlinkSync(join(root, 'packages/local'), join(root, 'node_modules', 'local'));
    write(join(outside, 'node_modules/away/package.json'), '{"name":"away"}');
    write(join(outside, 'node_modules/away/skills/x/SKILL.md'), 'x');
    symlinkSync(join(outside, 'node_modules/away'), join(root, 'node_modules', 'away'));
    const found = await readInstalledPackageSkills(root);
    expect(names(found.packages)).toEqual(['stored']);
    expect(found.refused).toEqual([
      { name: 'away', reason: 'it is installed outside the project' },
      { name: 'local', reason: 'it is a linked local package' },
    ]);
  });

  it('refuses a symlink below skills/, a package above the limits and one installed under another name', async () => {
    manifest('', { dependencies: deps('linked', 'many', 'large', 'alias') });
    const linked = install('linked', ['linked']);
    write(join(outside, 'secret.txt'), 'secret');
    symlinkSync(join(outside, 'secret.txt'), join(linked, 'skills/linked/notes.md'));
    const many = install('many', ['many']);
    for (let i = 0; i < PACKAGE_SKILLS_MAX_FILES; i++) writeFileSync(join(many, 'skills/many', `${i}.md`), '');
    writeFileSync(join(install('large', ['large']), 'skills/large/big.md'), Buffer.alloc(PACKAGE_SKILLS_MAX_BYTES + 1));
    write(join(install('alias', ['alias']), 'package.json'), '{"name":"real"}');
    const found = await readInstalledPackageSkills(root);
    expect(found.packages).toEqual([]);
    expect(found.hash).toBeNull();
    expect(Object.fromEntries(found.refused.map(({ name, reason }) => [name, reason]))).toEqual({
      alias: 'the installed package is real',
      large: 'more than 20 MB in skills/',
      linked: 'skills/linked/notes.md is a link or a special file',
      many: 'more than 2000 files in skills/',
    });
  });

  it('lists packages brought along, but not those the project names itself', async () => {
    manifest('', { dependencies: deps('@acme/react', '@acme/named') });
    install('@acme/react', ['react'], { dependencies: ['@acme/core', '@acme/named', '@acme/bare'] });
    install('@acme/core', ['core'], { version: '3.0.0' });
    install('@acme/named', ['named']);
    install('@acme/bare', []);
    const found = await readInstalledPackageSkills(root, ['@acme/*']);
    expect(names(found.packages)).toEqual(['@acme/named', '@acme/react']);
    expect(found.broughtAlong).toEqual([{ name: '@acme/core', version: '3.0.0', license: 'MIT' }]);
  });

  it('keeps the hash for a new version with the same text and changes it with the text', async () => {
    manifest('', { dependencies: deps('a') });
    install('a', ['a'], { version: '1.0.0' });
    const first = (await readInstalledPackageSkills(root)).hash;
    install('a', ['a'], { version: '2.0.0' });
    expect((await readInstalledPackageSkills(root)).hash).toBe(first);
    install('a', ['a'], { text: 'Changed.' });
    expect((await readInstalledPackageSkills(root)).hash).not.toBe(first);
  });
});

describe('snapshotPackageSkills', () => {
  it('copies the text, and the pack scan finds the same names without a collision between packages', async () => {
    manifest('', { dependencies: deps('@acme/core', '@acme/react') });
    install('@acme/core', ['state', 'core'], {});
    install('@acme/react', ['state', 'x/state', 'react']);
    const installed = await readInstalledPackageSkills(root);
    const dir = join(outside, installed.hash!);
    await snapshotPackageSkills(dir, installed);
    expect(JSON.parse(readFileSync(join(dir, 'packages.json'), 'utf8'))).toEqual([
      { name: '@acme/core', version: '1.0.0', license: 'MIT' },
      { name: '@acme/react', version: '1.0.0', license: 'MIT' },
    ]);
    const read = await readPackManifest(dir, 'npm-packages');
    expect(read.license).toBe('MIT');
    expect(names(read.skills).sort()).toEqual(['core', 'core-state', 'react', 'react-state', 'react-x-state']);
    expect(names(read.skills).sort()).toEqual(installed.packages.flatMap((pkg) => pkg.skills).sort());
    expect(read.skills.every((entry) => entry.renamed)).toBe(true);
  });

  it('writes nothing when the installed text changed after it was hashed', async () => {
    manifest('', { dependencies: deps('a') });
    const dir = install('a', ['a']);
    const installed = await readInstalledPackageSkills(root);
    writeFileSync(join(dir, 'skills/a/SKILL.md'), 'other');
    await expect(snapshotPackageSkills(join(outside, installed.hash!), installed)).rejects.toThrow('changed while they were copied');
    expect(existsSync(join(outside, installed.hash!))).toBe(false);
  });
});
