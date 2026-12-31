/**
 * PAN-5754 D-12, PAN-6073: which sandbox binaries a launch uses, the refusal, the links that put
 * them at the front of PATH, and the launcher's PATH filter.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, chownSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { socatPathEntry } from '../../isolation-prereqs/socat.js';
import {
  claudeSandboxUnavailableMessage,
  findClaudeSandboxBinaries,
  pathFilterLines,
  sandboxPathEntries,
  untrustedReason,
} from '../prerequisites.js';
import { homeOutsideTmp, installManagedSocat, removeDir, SOCAT_BYTES, socatDeps, trustedBinDir, writeBinaries } from './sandbox-fixtures.js';

let home: string;
let trusted: string;
/** A root the agent can write, like its workspace. */
let writable: string;

beforeEach(() => {
  home = homeOutsideTmp();
  trusted = trustedBinDir(['bwrap', 'socat']);
  writable = realpathSync(mkdtempSync(join(tmpdir(), 'pan-5754-writable-')));
});

afterEach(() => {
  for (const dir of [home, trusted, writable]) removeDir(dir);
});

const linux = (searchPath: string, download: Uint8Array | null = null) => ({ platform: 'linux' as const, searchPath, socat: socatDeps(home, download), hookNodes: [guardNode()] });
const guardNode = () => join(home, 'tools', 'bin', 'node');

describe('findClaudeSandboxBinaries', () => {
  describe('the Node for the write guard (PAN-8130)', () => {
    const find = async (hookNodes: string[], platform: NodeJS.Platform = 'darwin') =>
      (await findClaudeSandboxBinaries({ install: false, writableRoots: [writable] }, { ...linux(trusted), platform, hookNodes })).guardNode;

    it.each(['linux', 'darwin', 'win32'] as const)('is a real path, and never one that the agent can write: %s', async (platform) => {
      writeBinaries(writable, ['node']);
      symlinkSync(guardNode(), join(writable, 'link'));
      const planted = join(writable, 'node');
      expect(await find([join(writable, 'link')], platform)).toEqual({ path: guardNode() });
      expect(await find([planted], platform)).toEqual({ refused: `${planted} is in a directory an isolated agent can write` });
      expect(await find([planted, guardNode()], platform)).toEqual({ path: guardNode() });
      expect(await find([], platform)).toEqual({ refused: 'Node.js was not found' });
    });

    it.each(['linux', 'darwin'] as const)("can be Homebrew's, below a folder that the group admin can write: %s", async (platform) => {
      const cellar = join(trusted, 'Cellar');
      const node = join(cellar, 'node', '24.1.0', 'bin', 'node');
      writeBinaries(join(cellar, 'node', '24.1.0', 'bin'), ['node']);
      // Every other user of this computer can be in that group, so the rule for bwrap refuses the folder.
      const otherGroup = process.getgroups?.().find((gid) => gid !== process.getgid?.());
      if (otherGroup !== undefined) chownSync(cellar, process.getuid!(), otherGroup);
      chmodSync(cellar, 0o775);
      symlinkSync(node, join(trusted, 'node'));
      expect(await find([join(trusted, 'node')], platform)).toEqual({ path: node });
    });

    it('is not one that every user can change, except on Windows, where every file looks like that', async () => {
      const open = join(trusted, 'open');
      writeBinaries(open, ['node']);
      chmodSync(open, 0o777);
      expect(await find([join(open, 'node')])).toEqual({ refused: `${open} is writable by every user` });
      expect(await find([join(open, 'node'), guardNode()])).toEqual({ path: guardNode() });
      expect(await find([join(open, 'node')], 'win32')).toEqual({ path: join(open, 'node') });
    });
  });

  it('needs nothing off Linux', async () => {
    expect(await findClaudeSandboxBinaries({ install: true, writableRoots: [] }, { platform: 'darwin', searchPath: '', hookNodes: [guardNode()] }))
      .toEqual({ managedSocatDir: null, linked: {}, missing: [], notes: [], guardNode: { path: guardNode() } });
  });

  it("uses Overdeck's verified socat and the bwrap on PATH", async () => {
    installManagedSocat(home);
    const found = await findClaudeSandboxBinaries({ install: false, writableRoots: [writable] }, linux(trusted));
    expect(found).toEqual({ managedSocatDir: socatPathEntry(home), linked: { bwrap: join(trusted, 'bwrap') }, missing: [], notes: [], guardNode: { path: guardNode() } });
  });

  it("installs Overdeck's socat at launch when it is missing, and only then", async () => {
    const looked = await findClaudeSandboxBinaries({ install: false, writableRoots: [writable] }, linux('', SOCAT_BYTES));
    expect(looked.managedSocatDir).toBeNull();
    expect(existsSync(join(socatPathEntry(home), 'socat'))).toBe(false);
    const launched = await findClaudeSandboxBinaries({ install: true, writableRoots: [writable] }, linux(trusted, SOCAT_BYTES));
    expect(launched.managedSocatDir).toBe(socatPathEntry(home));
    expect(launched.missing).toEqual([]);
  });

  it("falls back to a socat on PATH when Overdeck's copy cannot be installed", async () => {
    const found = await findClaudeSandboxBinaries({ install: true, writableRoots: [writable] }, linux(trusted));
    expect(found.managedSocatDir).toBeNull();
    expect(found.linked).toEqual({ bwrap: join(trusted, 'bwrap'), socat: join(trusted, 'socat') });
    expect(found.notes.join('\n')).toMatch(/Could not download socat/);
  });

  it("refuses Overdeck's verified socat when its directory is in a root the agent can write", async () => {
    installManagedSocat(home);
    const found = await findClaudeSandboxBinaries({ install: false, writableRoots: [home] }, linux(trusted));
    expect(found.managedSocatDir).toBeNull();
    expect(found.missing).toEqual(['socat']);
    expect(found.notes).toEqual([`Overdeck's socat: ${join(socatPathEntry(home), 'socat')} is in a directory an isolated agent can write`]);
  });

  it('skips empty, "." and relative PATH entries, even one that would find the binaries', async () => {
    const relativeToCwd = relative(process.cwd(), trusted);
    expect(isAbsolute(relativeToCwd)).toBe(false);
    const found = await findClaudeSandboxBinaries({ install: false, writableRoots: [writable] }, linux(['', '.', relativeToCwd, `./${relativeToCwd}`].join(':')));
    expect(found.missing).toEqual(['bwrap', 'socat']);
    expect(found.notes).toEqual([]);
  });

  it('never uses a binary the agent could change, and takes a usable one later on PATH', async () => {
    const planted = join(writable, 'node_modules', '.bin');
    writeBinaries(planted, ['bwrap', 'socat']);
    // A link in a directory the agent cannot write that resolves into one it can.
    const linkDir = trustedBinDir([]);
    symlinkSync(join(planted, 'bwrap'), join(linkDir, 'bwrap'));
    // A copy whose directory, or a directory above it, others can write.
    const openParent = trustedBinDir(['bwrap']);
    chmodSync(openParent, 0o777);
    const openAncestor = trustedBinDir([]);
    writeBinaries(join(openAncestor, 'deep', 'bin'), ['bwrap']);
    chmodSync(openAncestor, 0o777);
    try {
      const searchPath = [planted, linkDir, openParent, join(openAncestor, 'deep', 'bin'), trusted].join(':');
      const found = await findClaudeSandboxBinaries({ install: false, writableRoots: [writable] }, linux(searchPath));
      expect(found.linked).toEqual({ bwrap: join(trusted, 'bwrap'), socat: join(trusted, 'socat') });
      expect(found.notes).toEqual([
        `socat at ${join(planted, 'socat')}: ${join(planted, 'socat')} is in a directory an isolated agent can write`,
        `bwrap at ${join(planted, 'bwrap')}: ${join(planted, 'bwrap')} is in a directory an isolated agent can write`,
        `bwrap at ${join(linkDir, 'bwrap')}: ${join(planted, 'bwrap')} is in a directory an isolated agent can write`,
        `bwrap at ${join(openParent, 'bwrap')}: ${openParent} is writable by other users`,
        `bwrap at ${join(openAncestor, 'deep', 'bin', 'bwrap')}: ${openAncestor} is writable by other users`,
      ]);

      const refused = await findClaudeSandboxBinaries({ install: false, writableRoots: [writable] }, linux(planted));
      expect(refused.missing).toEqual(['bwrap', 'socat']);
      expect(claudeSandboxUnavailableMessage(refused)).toBe(
        `agent isolation: Claude Code sandbox unavailable (missing: bwrap, socat; ${refused.notes.join('; ')}). `
        + 'Run pan install to set it up, or set agents.isolation.enabled: false in ~/.overdeck/config.yaml to run agents unisolated',
      );
    } finally {
      for (const dir of [linkDir, openParent, openAncestor]) removeDir(dir);
    }
  });
});

describe('untrustedReason and group-writable directories', () => {
  it("allows this user's own primary group, and refuses another group", async () => {
    const dir = trustedBinDir(['bwrap']);
    try {
      chmodSync(dir, 0o775);
      expect(await untrustedReason(join(dir, 'bwrap'), [])).toBeNull();
      const otherGroup = process.getgroups?.().find((gid) => gid !== process.getgid?.());
      if (otherGroup !== undefined) {
        chownSync(dir, process.getuid!(), otherGroup);
        expect(await untrustedReason(join(dir, 'bwrap'), [])).toBe(`${dir} is writable by other users`);
      }
    } finally {
      removeDir(dir);
    }
  });
});

describe('sandboxPathEntries', () => {
  it("links PATH binaries into one directory, ahead of Overdeck's socat directory", async () => {
    const dir = join(home, 'isolation', 'agent', 'a', 'sandbox-bin');
    const entries = await sandboxPathEntries({ managedSocatDir: '/m', linked: { bwrap: join(trusted, 'bwrap') }, missing: [], notes: [] }, dir, [writable]);
    expect(entries).toEqual([dir, '/m']);
    expect(readlinkSync(join(dir, 'bwrap'))).toBe(join(trusted, 'bwrap'));
    expect(readdirSync(dir)).toEqual(['bwrap']);
  });

  it('removes everything else in the directory, so nothing in it can shadow another command', async () => {
    const dir = join(home, 'sandbox-bin');
    writeBinaries(dir, ['node', 'git', 'socat']);
    mkdirSync(join(dir, 'nested'));
    await sandboxPathEntries({ managedSocatDir: '/m', linked: { bwrap: join(trusted, 'bwrap') }, missing: [], notes: [] }, dir, [writable]);
    expect(readdirSync(dir)).toEqual(['bwrap']);
  });

  it('refuses a directory in a root the agent can write, or one that is a link', async () => {
    const binaries = { managedSocatDir: null, linked: { bwrap: join(trusted, 'bwrap') }, missing: [], notes: [], guardNode: { path: guardNode() } };
    await expect(sandboxPathEntries(binaries, join(writable, 'sandbox-bin'), [writable]))
      .rejects.toThrow(/sandbox binary directory refused \(.* is in a directory an isolated agent can write\)/);
    symlinkSync(writable, join(home, 'linked-bin'));
    await expect(sandboxPathEntries(binaries, join(home, 'linked-bin'), [writable])).rejects.toThrow(/is not a directory|is in a directory an isolated agent can write/);
  });
});

describe('pathFilterLines', () => {
  function filtered(path: string, roots: string[]): string {
    const script = [...pathFilterLines(roots), 'printf %s "$PATH"'].join('\n');
    return spawnSync('/bin/bash', ['-c', script], { encoding: 'utf8', env: { PATH: path } }).stdout;
  }

  it('drops empty, relative, missing and agent-writable entries, by spelling and by real path', () => {
    const planted = join(writable, 'bin');
    mkdirSync(planted);
    const linkOut = join(home, 'to-writable');
    symlinkSync(planted, linkOut);
    const path = ['', '.', 'bin', planted, linkOut, join(home, 'missing'), trusted, '/usr/bin', ''].join(':');
    expect(filtered(path, [writable])).toBe(`${trusted}:/usr/bin`);
  });

  it('keeps or drops entries with spaces, newlines, glob characters or a leading dash by where they are', () => {
    const names = ['with space', 'new\nline', 'glob*[x]?', '-dash'];
    const kept = names.map((name) => join(home, name));
    const dropped = names.map((name) => join(writable, name));
    for (const dir of [...kept, ...dropped]) mkdirSync(dir);
    const path = [...dropped, ...kept, '-relative', '/usr/bin'].join(':');
    expect(filtered(path, [writable]).split(':')).toEqual([...kept, '/usr/bin']);
  });

  it('treats glob characters in a root literally', () => {
    const root = join(writable, 'r*[x]');
    const lookalike = join(home, 'rZZx');
    mkdirSync(join(root, 'bin'), { recursive: true });
    mkdirSync(lookalike);
    expect(filtered([join(root, 'bin'), lookalike].join(':'), [root])).toBe(lookalike);
  });

  it('is not diverted by functions exported into its environment', () => {
    const marker = join(writable, 'function-ran');
    const fn = `() { touch '${marker}'; }`;
    const script = [...pathFilterLines([writable]), 'printf %s "$PATH"'].join('\n');
    const out = spawnSync('/bin/bash', ['-c', script], {
      encoding: 'utf8',
      env: { PATH: `${writable}:/usr/bin:/bin`, 'BASH_FUNC_cd%%': fn, 'BASH_FUNC_pwd%%': fn, 'BASH_FUNC_export%%': fn, 'BASH_FUNC_set%%': fn, 'BASH_FUNC_unset%%': fn, 'BASH_FUNC_continue%%': fn },
    }).stdout;
    expect(out).toBe('/usr/bin:/bin');
    expect(existsSync(marker)).toBe(false);
  });

  it('runs no command from the PATH it cleans', () => {
    const planted = join(writable, 'bin');
    const marker = join(writable, 'ran');
    mkdirSync(planted);
    for (const name of ['cd', 'pwd', 'readlink', 'realpath']) {
      writeFileSync(join(planted, name), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
    }
    expect(filtered(`${planted}:/usr/bin:/bin`, [writable])).toBe('/usr/bin:/bin');
    expect(existsSync(marker)).toBe(false);
  });
});
