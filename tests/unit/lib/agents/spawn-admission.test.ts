/**
 * PAN-6944: spawnRun's admission door still refuses Overdeck review and test
 * agents on a Deft issue, now through assertSpawnAdmitted.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { seedSharedPrefix } from '../../../helpers/shared-prefix.js';
import { usersHomeInUse } from '../../../helpers/users-home.js';

const deft = vi.hoisted(() => ({ isDeft: vi.fn(async () => true) }));
vi.mock('../../../../src/lib/deft/issue-pipeline.js', () => ({ isDeftPipelineIssue: deft.isDeft }));

const { assertSpawnAdmitted } = await import('../../../../src/lib/agents/spawn-admission.js');
const { DeftPipelineRoleRefusedError } = await import('../../../../src/lib/deft/role-refusal.js');

describe('assertSpawnAdmitted', () => {
  it('throws the same Deft refusal for a review agent', async () => {
    await expect(assertSpawnAdmitted('pan-1', 'review')).rejects.toBeInstanceOf(DeftPipelineRoleRefusedError);
    await expect(assertSpawnAdmitted('pan-1', 'review')).rejects.toThrow('PAN-1 runs on Deft; Overdeck does not spawn a review agent for it');
  });

  it('admits a work agent on a Deft issue', async () => {
    await expect(assertSpawnAdmitted('PAN-1', 'work')).resolves.toBeUndefined();
  });
});

it('refuses a start for an issue of another dashboard, before anything else is asked (PAN-7850)', async () => {
  deft.isDeft.mockClear();
  const restore = usersHomeInUse();
  try {
    await expect(assertSpawnAdmitted('PAN-1', 'work')).rejects.toThrow('only looks at PAN-1');
    expect(deft.isDeft).not.toHaveBeenCalled();
  } finally {
    restore();
  }
});

it('refuses work and strike in a folder without Git, and admits plan and worker (PAN-8091)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'admission-plain-'));
  const unregister = seedSharedPrefix({ notes: { name: 'Notes', path: root, issue_prefix: 'NOTE' } });
  deft.isDeft.mockResolvedValue(false);
  try {
    for (const role of ['work', 'strike'] as const) {
      await expect(assertSpawnAdmitted('NOTE-5', role)).rejects.toThrow('Notes is a folder without Git. Planning and conversations work here. Building needs a Git repository.');
    }
    for (const role of ['plan', 'worker'] as const) await expect(assertSpawnAdmitted('NOTE-5', role)).resolves.toBeUndefined();
  } finally {
    unregister();
    rmSync(root, { recursive: true, force: true });
  }
});
