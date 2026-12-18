import { describe, expect, it } from 'vitest';
import { readBaseRevisionBlob, type ScenarioGit } from '../factory-cases-load.js';

const COMMIT = 'a'.repeat(40);
const OID = 'b'.repeat(40);
const TEXT = '{"version":1}';

function recordingGit(listing: string): { git: ScenarioGit; calls: string[][] } {
  const calls: string[][] = [];
  const git: ScenarioGit = async (_repoRoot, args) => {
    calls.push(args);
    if (args[0] === 'rev-parse') return `${COMMIT}\n`;
    if (args[0] === 'ls-tree') return listing;
    if (args[0] === 'cat-file' && args[1] === '-s') return `${TEXT.length}\n`;
    if (args[0] === 'cat-file' && args[1] === 'blob') return TEXT;
    throw new Error(`unexpected git call: ${args.join(' ')}`);
  };
  return { git, calls };
}

describe('readBaseRevisionBlob', () => {
  it('reads exactly the given path at the resolved base commit, with no fetch', async () => {
    const { git, calls } = recordingGit(`100644 blob ${OID}\t.pan/workflows.json\0`);
    const result = await readBaseRevisionBlob('/repo', 'main', '.pan/workflows.json', git);
    expect(result).toEqual({ status: 'read', baseRef: 'origin/main', baseCommit: COMMIT, text: TEXT });
    expect(calls).toEqual([
      ['rev-parse', '--verify', '--quiet', 'origin/main^{commit}'],
      ['ls-tree', '-z', COMMIT, '--', '.pan/workflows.json'],
      ['cat-file', '-s', OID],
      ['cat-file', 'blob', OID],
    ]);
    expect(calls.some((args) => args[0] === 'fetch')).toBe(false);
  });

  it('reports absent when the path has no tree entry at the base commit', async () => {
    const { git, calls } = recordingGit('');
    const result = await readBaseRevisionBlob('/repo', 'main', '.pan/workflows.json', git);
    expect(result).toEqual({ status: 'absent', baseRef: 'origin/main', baseCommit: COMMIT });
    expect(calls.map((args) => args[0])).toEqual(['rev-parse', 'ls-tree']);
  });

  it('reports invalid for a non-regular entry and unavailable for an unsafe base branch', async () => {
    const { git } = recordingGit(`120000 blob ${OID}\t.pan/workflows.json\0`);
    expect(await readBaseRevisionBlob('/repo', 'main', '.pan/workflows.json', git)).toEqual({
      status: 'invalid',
      baseRef: 'origin/main',
      baseCommit: COMMIT,
      error: 'manifest is not a regular file (mode 120000, type blob)',
    });
    const unsafe = recordingGit('');
    expect(await readBaseRevisionBlob('/repo', '../main', '.pan/workflows.json', unsafe.git)).toMatchObject({
      status: 'unavailable',
      reason: 'bad-base-branch',
    });
    expect(unsafe.calls).toEqual([]);
  });
});
