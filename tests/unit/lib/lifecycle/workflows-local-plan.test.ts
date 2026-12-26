/**
 * PAN-7128: a deep wipe that deletes the issue's branches removes its local
 * plan store, so a new plan with the same item ids starts with no old status.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../src/lib/lifecycle/teardown-workspace.js', () => ({
  teardownWorkspace: vi.fn(() => Effect.succeed([])),
}));

import { deepWipe } from '../../../../src/lib/lifecycle/workflows.js';
import { hasLocalPlan, writeLocalPlanSpec } from '../../../../src/lib/xbrief/local-plan-store.js';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'workflows-local-plan-'));
  mkdirSync(join(root, 'home'), { recursive: true });
  vi.stubEnv('OVERDECK_HOME', join(root, 'home'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('deep wipe and the local plan store (PAN-7128)', () => {
  it('removes the store when the wipe deletes branches (ac5)', async () => {
    writeLocalPlanSpec('PAN-1', '{}');
    await Effect.runPromise(deepWipe({ issueId: 'PAN-1', projectPath: join(root, 'project') }, { resetIssue: false, deleteBranches: true }));
    expect(hasLocalPlan('PAN-1')).toBe(false);
  });

  it('keeps the store when the wipe keeps branches', async () => {
    writeLocalPlanSpec('PAN-1', '{}');
    await Effect.runPromise(deepWipe({ issueId: 'PAN-1', projectPath: join(root, 'project') }, { resetIssue: false, deleteBranches: false }));
    expect(hasLocalPlan('PAN-1')).toBe(true);
  });
});
