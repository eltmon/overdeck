/**
 * PAN-6483: GET /api/agents/:agentId/diffs/:turnId?filesOnly=1 answers the
 * turn's full file list without computing a patch, so the Diff panel can list
 * every file of a turn whose summary was capped at 50.
 */
import { Effect } from 'effect';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const checkpoint = vi.hoisted(() => ({
  listCheckpoints: vi.fn(),
  diffCheckpoints: vi.fn(),
  diffCheckpointFiles: vi.fn(),
}));

vi.mock('../../../../../src/lib/checkpoint/checkpoint-manager.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../../src/lib/checkpoint/checkpoint-manager.js')>()),
  listCheckpoints: checkpoint.listCheckpoints,
  diffCheckpoints: checkpoint.diffCheckpoints,
  diffCheckpointFiles: checkpoint.diffCheckpointFiles,
}));

import { readTurnDiffResponse } from '../../../../../src/dashboard/server/routes/diffs.js';

const sixtyFiles = Array.from({ length: 60 }, (_, i) => ({ path: `f${i}.ts`, kind: 'modified', additions: 1, deletions: 0 }));
const base = { workspace: '/w', agentId: 'agent-1', turnId: 't1', diffOptions: {} };

beforeEach(() => {
  checkpoint.listCheckpoints.mockReset().mockReturnValue(Effect.succeed(['t0', 't1']));
  checkpoint.diffCheckpoints.mockReset().mockReturnValue(Effect.succeed('diff --git a/f0.ts b/f0.ts\n'));
  checkpoint.diffCheckpointFiles.mockReset().mockReturnValue(Effect.succeed(sixtyFiles));
});

describe('readTurnDiffResponse (PAN-6483)', () => {
  it('returns all 60 files and computes no patch with filesOnly', async () => {
    const result = await readTurnDiffResponse({ ...base, filesOnly: true });
    expect(result).toEqual({ status: 200, body: { agentId: 'agent-1', turnId: 't1', fromTurnId: 't0', files: sixtyFiles } });
    expect(checkpoint.diffCheckpointFiles).toHaveBeenCalledWith('/w', 'agent-1', 't0', 't1', {});
    expect(checkpoint.diffCheckpoints).not.toHaveBeenCalled();
  });

  it('returns the unified diff without filesOnly', async () => {
    const result = await readTurnDiffResponse({ ...base, filePath: 'f0.ts', filesOnly: false });
    expect(result).toEqual({
      status: 200,
      body: { agentId: 'agent-1', turnId: 't1', fromTurnId: 't0', diff: 'diff --git a/f0.ts b/f0.ts\n' },
    });
    expect(checkpoint.diffCheckpoints).toHaveBeenCalledWith('/w', 'agent-1', 't0', 't1', 'f0.ts', {});
    expect(checkpoint.diffCheckpointFiles).not.toHaveBeenCalled();
  });

  it('answers 404 for an unknown turn', async () => {
    const result = await readTurnDiffResponse({ ...base, turnId: 'missing', filesOnly: true });
    expect(result).toEqual({ status: 404, body: { error: 'Checkpoint not found' } });
    expect(checkpoint.diffCheckpointFiles).not.toHaveBeenCalled();
  });
});
