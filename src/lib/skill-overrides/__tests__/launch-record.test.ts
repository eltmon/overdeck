/**
 * PAN-6239 WI-3: the per-launch record round-trips, rejects anything that is
 * not a version-1 record, is written mode 0600, and a hot apply updates only an
 * existing record.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  LAUNCH_RECORD_FILE,
  launchRecordPath,
  packsOfSelection,
  readLaunchRecord,
  recordHotApply,
  writeLaunchRecord,
  type LaunchRecord,
} from '../launch-record.js';

let home: string;
let savedHome: string | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'launch-record-'));
  savedHome = process.env.OVERDECK_HOME;
  process.env.OVERDECK_HOME = home;
});

afterEach(() => {
  if (savedHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = savedHome;
  rmSync(home, { recursive: true, force: true });
});

function record(overrides: Partial<LaunchRecord> = {}): LaunchRecord {
  return {
    version: 1,
    harness: 'claude-code',
    launchedAt: '2026-12-06T23:00:00.000Z',
    hidden: ['deft-pointer', 'refactor-radar', 'semgrep'],
    hiddenBy: { 'deft-pointer': 'deft', semgrep: 'semgrep' },
    packs: { pstack: ['grill-me', 'unslop'] },
    pendingPacks: null,
    ...overrides,
  };
}

describe('launchRecordPath', () => {
  it('puts the record in the launch dir of the key', () => {
    expect(launchRecordPath('conv-lead')).toBe(join(home, 'launch', 'conv-lead', LAUNCH_RECORD_FILE));
  });

  it('refuses keys that escape the launch dir', () => {
    expect(launchRecordPath('../x')).toBeUndefined();
    expect(launchRecordPath('..')).toBeUndefined();
    expect(launchRecordPath('.')).toBeUndefined();
    expect(launchRecordPath('')).toBeUndefined();
    expect(launchRecordPath('a/b')).toBeUndefined();
  });
});

describe('writeLaunchRecord / readLaunchRecord', () => {
  it('round-trips a record', async () => {
    const path = launchRecordPath('agent-pan-1')!;
    await writeLaunchRecord(path, record());
    expect(await readLaunchRecord(path)).toEqual(record());
  });

  it('writes the file with mode 0600', async () => {
    const path = launchRecordPath('agent-pan-1')!;
    await writeLaunchRecord(path, record());
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it('reads a missing, empty, non-JSON or version-2 file as null', async () => {
    const dir = join(home, 'launch', 'k');
    mkdirSync(dir, { recursive: true });
    const path = join(dir, LAUNCH_RECORD_FILE);
    expect(await readLaunchRecord(path)).toBeNull();
    writeFileSync(path, '');
    expect(await readLaunchRecord(path)).toBeNull();
    writeFileSync(path, '{not json');
    expect(await readLaunchRecord(path)).toBeNull();
    writeFileSync(path, JSON.stringify({ ...record(), version: 2 }));
    expect(await readLaunchRecord(path)).toBeNull();
    writeFileSync(path, JSON.stringify({ ...record(), packs: { pstack: 'unslop' } }));
    expect(await readLaunchRecord(path)).toBeNull();
  });
});

describe('recordHotApply', () => {
  it('replaces packs and clears pendingPacks on a hot apply', async () => {
    const path = launchRecordPath('conv-lead')!;
    await writeLaunchRecord(path, record({ pendingPacks: { pstack: ['unslop'] } }));
    await recordHotApply(path, { mattpocock: ['tdd'] }, 'hot');
    expect(await readLaunchRecord(path)).toEqual(record({ packs: { mattpocock: ['tdd'] }, pendingPacks: null }));
  });

  it('sets pendingPacks and keeps packs on a queued or sent apply', async () => {
    const path = launchRecordPath('conv-lead')!;
    await writeLaunchRecord(path, record());
    await recordHotApply(path, { mattpocock: ['tdd'] }, 'queued');
    expect(await readLaunchRecord(path)).toEqual(record({ pendingPacks: { mattpocock: ['tdd'] } }));
    await recordHotApply(path, { mattpocock: ['grilling'] }, 'sent');
    expect(await readLaunchRecord(path)).toEqual(record({ pendingPacks: { mattpocock: ['grilling'] } }));
  });

  it('writes nothing when no record exists', async () => {
    const path = launchRecordPath('conv-lead')!;
    await recordHotApply(path, { mattpocock: ['tdd'] }, 'hot');
    expect(() => readFileSync(path)).toThrow();
  });
});

describe('packsOfSelection', () => {
  it('maps each pack to its sorted skill names', () => {
    expect(
      packsOfSelection({
        packs: [
          { id: 'pstack', commit: 'c', root: '/r', skills: [{ name: 'unslop', dir: 'skills/unslop' }, { name: 'grill-me', dir: 'skills/grill-me' }] },
          { id: 'mattpocock', commit: 'd', root: '/m', skills: [] },
        ],
      }),
    ).toEqual({ pstack: ['grill-me', 'unslop'], mattpocock: [] });
  });
});
