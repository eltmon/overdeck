/**
 * PAN-5754 D-12, PAN-6073: which sandbox binaries a launch uses, the refusal, and the links that
 * put them at the front of PATH.
 */
import { chmodSync, existsSync, mkdtempSync, readlinkSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { socatPathEntry } from '../../isolation-prereqs/socat.js';
import { claudeSandboxUnavailableMessage, findClaudeSandboxBinaries, sandboxPathEntries } from '../prerequisites.js';
import { installManagedSocat, removeDir, SOCAT_BYTES, socatDeps, trustedBinDir, writeBinaries } from './sandbox-fixtures.js';

let home: string;
let trusted: string;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'pan-5754-prereq-')));
  trusted = realpathSync(trustedBinDir(['bwrap', 'socat']));
});

afterEach(() => {
  removeDir(home);
  removeDir(trusted);
});

describe('findClaudeSandboxBinaries', () => {
  it('needs nothing off Linux', async () => {
    expect(await findClaudeSandboxBinaries({ install: true, writableRoots: [] }, { platform: 'darwin', searchPath: '' }))
      .toEqual({ managedSocatDir: null, linked: {}, missing: [], notes: [] });
  });

  it("uses Overdeck's verified socat and the bwrap on PATH", async () => {
    installManagedSocat(home);
    const found = await findClaudeSandboxBinaries({ install: false, writableRoots: [] }, { platform: 'linux', searchPath: trusted, socat: socatDeps(home) });
    expect(found).toEqual({ managedSocatDir: socatPathEntry(home), linked: { bwrap: join(trusted, 'bwrap') }, missing: [], notes: [] });
  });

  it("installs Overdeck's socat at launch when it is missing, and only then", async () => {
    const looked = await findClaudeSandboxBinaries({ install: false, writableRoots: [] }, { platform: 'linux', searchPath: '', socat: socatDeps(home, SOCAT_BYTES) });
    expect(looked.managedSocatDir).toBeNull();
    expect(existsSync(join(socatPathEntry(home), 'socat'))).toBe(false);
    const launched = await findClaudeSandboxBinaries({ install: true, writableRoots: [] }, { platform: 'linux', searchPath: trusted, socat: socatDeps(home, SOCAT_BYTES) });
    expect(launched.managedSocatDir).toBe(socatPathEntry(home));
    expect(launched.missing).toEqual([]);
  });

  it("falls back to a socat on PATH when Overdeck's copy cannot be installed", async () => {
    const found = await findClaudeSandboxBinaries({ install: true, writableRoots: [] }, { platform: 'linux', searchPath: trusted, socat: socatDeps(home) });
    expect(found.managedSocatDir).toBeNull();
    expect(found.linked).toEqual({ bwrap: join(trusted, 'bwrap'), socat: join(trusted, 'socat') });
    expect(found.notes.join('\n')).toMatch(/Could not download socat/);
  });

  it('never uses a binary in a directory the agent can write, or one other users can write', async () => {
    const writable = join(home, 'pnpm-bin');
    writeBinaries(writable, ['bwrap', 'socat']);
    const shared = trustedBinDir(['bwrap']);
    chmodSync(join(shared, 'bwrap'), 0o775);
    try {
      const found = await findClaudeSandboxBinaries(
        { install: false, writableRoots: [home] },
        { platform: 'linux', searchPath: [writable, realpathSync(shared), trusted].join(':'), socat: socatDeps(home) },
      );
      // The usable copies later on PATH win over the earlier ones.
      expect(found.linked).toEqual({ bwrap: join(trusted, 'bwrap'), socat: join(trusted, 'socat') });
      expect(found.notes).toEqual(expect.arrayContaining([
        `bwrap at ${join(writable, 'bwrap')} is in a directory an isolated agent can write`,
        `socat at ${join(writable, 'socat')} is in a directory an isolated agent can write`,
        `bwrap at ${join(realpathSync(shared), 'bwrap')} is writable by other users`,
      ]));

      const refused = await findClaudeSandboxBinaries({ install: false, writableRoots: [home] }, { platform: 'linux', searchPath: writable, socat: socatDeps(home) });
      expect(refused.missing).toEqual(['bwrap', 'socat']);
      expect(claudeSandboxUnavailableMessage(refused)).toBe(
        `agent isolation: Claude Code sandbox unavailable (missing: bwrap, socat; ${refused.notes.join('; ')}). `
        + 'Run pan install to set it up, or set agents.isolation.enabled: false in ~/.overdeck/config.yaml to run agents unisolated',
      );
    } finally {
      removeDir(shared);
    }
  });
});

describe('sandboxPathEntries', () => {
  it("links PATH binaries into one directory, ahead of Overdeck's socat directory", async () => {
    const dir = join(home, 'isolation', 'agent', 'a', 'sandbox-bin');
    const entries = await sandboxPathEntries({ managedSocatDir: '/m', linked: { bwrap: join(trusted, 'bwrap') }, missing: [], notes: [] }, dir);
    expect(entries).toEqual([dir, '/m']);
    expect(readlinkSync(join(dir, 'bwrap'))).toBe(join(trusted, 'bwrap'));
    expect(existsSync(join(dir, 'socat'))).toBe(false);
  });

  it('removes a link the launch no longer uses, so it cannot shadow the verified socat', async () => {
    const dir = join(home, 'sandbox-bin');
    await sandboxPathEntries({ managedSocatDir: null, linked: { bwrap: join(trusted, 'bwrap'), socat: join(trusted, 'socat') }, missing: [], notes: [] }, dir);
    expect(readlinkSync(join(dir, 'socat'))).toBe(join(trusted, 'socat'));
    const entries = await sandboxPathEntries({ managedSocatDir: '/m', linked: { bwrap: join(trusted, 'bwrap') }, missing: [], notes: [] }, dir);
    expect(entries).toEqual([dir, '/m']);
    expect(existsSync(join(dir, 'socat'))).toBe(false);
  });
});
