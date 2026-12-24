/**
 * PAN-7119 FR-6: dashboard copies that no process and no Overdeck file uses
 * are removed; everything else, and everything when the process list is
 * unknown, is kept.
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { removeUnusedDashboardCopies, type DashboardCopyCleanupDeps } from '../../../../src/lib/deploy/dashboard-copy-cleanup.js';

const NOW = Date.parse('2026-12-23T12:00:00.000Z');
const TWO_HOURS_AGO = new Date(NOW - 2 * 60 * 60 * 1000);
const TEN_MINUTES_AGO = new Date(NOW - 10 * 60 * 1000);

let tmp: string;
let home: string;
let copiesDir: string;
let refs: string;

function makeCopy(id: string, createdAt: Date | null = TWO_HOURS_AGO): string {
  const dir = join(copiesDir, id);
  mkdirSync(join(dir, 'node_modules', '@overdeck', 'core', 'dist'), { recursive: true });
  if (createdAt) {
    writeFileSync(join(dir, 'copy.json'), JSON.stringify({
      version: '1.0.0',
      fingerprint: 'abcdef012345',
      sourceRoot: '/home/u/.npm/_npx/abc/node_modules/@overdeck/core',
      sourceKind: 'npx',
      createdAt: createdAt.toISOString(),
    }));
  }
  utimesSync(dir, TWO_HOURS_AGO, TWO_HOURS_AGO);
  return dir;
}

function deps(overrides: Partial<DashboardCopyCleanupDeps> = {}): Partial<DashboardCopyCleanupDeps> {
  return {
    home,
    platform: 'linux',
    now: () => NOW,
    ownCopyDir: () => null,
    commandLines: async () => ['/usr/bin/node /usr/lib/node_modules/npm/bin/npm-cli.js install'],
    referenceFiles: async () => [join(refs, 'pan'), join(refs, 'overdeck'), join(refs, 'unit.service'), join(refs, 'agent.plist')],
    ...overrides,
  };
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'dashboard-copy-cleanup-'));
  home = join(tmp, 'home');
  copiesDir = join(home, 'dashboard-copies');
  refs = join(tmp, 'refs');
  mkdirSync(copiesDir, { recursive: true });
  mkdirSync(refs, { recursive: true });
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe('removeUnusedDashboardCopies', () => {
  it('deletes a copy older than an hour that nothing names', async () => {
    const old = makeCopy('1.0.0-aaaaaaaaaaaa');

    const result = await removeUnusedDashboardCopies(deps());

    expect(result).toEqual({ removed: [old], kept: [] });
    expect(readdirSync(copiesDir)).toEqual([]);
  });

  it('keeps the copy this process runs from', async () => {
    const own = makeCopy('1.0.0-aaaaaaaaaaaa');

    const result = await removeUnusedDashboardCopies(deps({ ownCopyDir: () => own }));

    expect(result).toEqual({ removed: [], kept: [own] });
  });

  it('keeps a copy made less than an hour ago, and one with no record touched recently', async () => {
    const fresh = makeCopy('1.0.0-aaaaaaaaaaaa', TEN_MINUTES_AGO);
    const unrecorded = makeCopy('1.0.0-bbbbbbbbbbbb', null);
    utimesSync(unrecorded, TEN_MINUTES_AGO, TEN_MINUTES_AGO);

    const result = await removeUnusedDashboardCopies(deps());

    expect(result.removed).toEqual([]);
    expect(result.kept.sort()).toEqual([fresh, unrecorded].sort());
  });

  it('keeps a copy a running command line names', async () => {
    const running = makeCopy('1.0.0-aaaaaaaaaaaa');
    const unused = makeCopy('1.0.0-bbbbbbbbbbbb');

    const result = await removeUnusedDashboardCopies(deps({
      commandLines: async () => [`/usr/bin/node ${running}/node_modules/@overdeck/core/dist/dashboard/server.js`],
    }));

    expect(result).toEqual({ removed: [unused], kept: [running] });
  });

  it.each(['pan', 'overdeck', 'unit.service', 'agent.plist'])('keeps a copy that %s names', async (file) => {
    const named = makeCopy('1.0.0-aaaaaaaaaaaa');
    writeFileSync(join(refs, file), `exec "/usr/bin/node" "${named}/node_modules/@overdeck/core/dist/cli/index.js" "$@"\n`);

    const result = await removeUnusedDashboardCopies(deps());

    expect(result).toEqual({ removed: [], kept: [named] });
  });

  it('does not take a longer copy name for a shorter one', async () => {
    const short = makeCopy('1.0.0-aaaaaaaaaaaa');
    const result = await removeUnusedDashboardCopies(deps({
      commandLines: async () => [`/usr/bin/node ${short}-other/node_modules/@overdeck/core/dist/cli/index.js`],
    }));

    expect(result.removed).toEqual([short]);
  });

  it.each([
    ['cannot be read', { commandLines: async () => null }],
    ['is empty', { commandLines: async () => [] }],
    ['is not on Linux or macOS', { platform: 'win32' as const, commandLines: undefined }],
  ])('deletes nothing when the process list %s', async (_label, override) => {
    const old = makeCopy('1.0.0-aaaaaaaaaaaa');
    mkdirSync(join(copiesDir, '.tmp-1-deadbeef'));
    utimesSync(join(copiesDir, '.tmp-1-deadbeef'), TWO_HOURS_AGO, TWO_HOURS_AGO);
    const base = deps(override);
    if (override.commandLines === undefined) delete (base as { commandLines?: unknown }).commandLines;

    const result = await removeUnusedDashboardCopies(base);

    expect(result.removed).toEqual([]);
    expect(existsSync(old)).toBe(true);
    expect(existsSync(join(copiesDir, '.tmp-1-deadbeef'))).toBe(true);
  });

  it('deletes temporary and trash folders older than an hour and keeps newer ones', async () => {
    const folders = {
      oldTmp: join(copiesDir, '.tmp-1-aaaaaaaa'),
      newTmp: join(copiesDir, '.tmp-2-bbbbbbbb'),
      oldTrash: join(copiesDir, '.trash-1.0.0-cccccccccccc-1'),
      newTrash: join(copiesDir, '.trash-1.0.0-dddddddddddd-2'),
    };
    for (const path of Object.values(folders)) mkdirSync(path);
    utimesSync(folders.oldTmp, TWO_HOURS_AGO, TWO_HOURS_AGO);
    utimesSync(folders.oldTrash, TWO_HOURS_AGO, TWO_HOURS_AGO);
    utimesSync(folders.newTmp, TEN_MINUTES_AGO, TEN_MINUTES_AGO);
    utimesSync(folders.newTrash, TEN_MINUTES_AGO, TEN_MINUTES_AGO);

    const result = await removeUnusedDashboardCopies(deps());

    expect(result.removed.sort()).toEqual([folders.oldTmp, folders.oldTrash].sort());
    expect(readdirSync(copiesDir).sort()).toEqual(['.tmp-2-bbbbbbbb', '.trash-1.0.0-dddddddddddd-2']);
  });
});
