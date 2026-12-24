/**
 * PAN-6983: an issue that tracks adopted PRs on their own branches gets no
 * Overdeck agent. Spawn refuses it (`workflow-start-gate.test.ts`); so do the
 * relaunch doors, a resume (feedback delivery, `pan tell`, crash recovery, the
 * Resume button) and a restart, for a work agent that was stopped before the
 * PRs were adopted.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setupOverdeckTestDb, teardownOverdeckTestDb, type OverdeckTestDb } from '../../../../tests/helpers/overdeck-test-db.js';
import { adoptedRelaunchRefusal, issueMembersPath } from '../../workspace-manager/issue-members.js';
import { saveAgentStateSync } from '../agent-state.js';
import { restartAgent } from '../recovery.js';
import { resumeAgent } from '../resume.js';

const REFUSAL = 'SVC-42 tracks adopted PRs on their own branches; Overdeck agents do not work on them.';

function writeRecord(text?: string): void {
  const path = issueMembersPath('SVC-42');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text ?? JSON.stringify({
    version: 1, issue: 'SVC-42', home: 'service',
    members: [
      { key: 'service', repository: 'github:acme/service', defaultBranch: 'main', baseSha: 'a'.repeat(40), targetBranch: 'main', state: 'ready' },
      {
        key: 'deploy', repository: 'github:acme/deploy', defaultBranch: 'main', baseSha: 'b'.repeat(40), targetBranch: 'main', state: 'ready',
        branch: 'deploy-svc-42',
        adopted: { number: 22, url: 'https://github.com/acme/deploy/pull/22', headSha: 'c'.repeat(40), adoptedAt: '2026-12-21T00:00:00.000Z' },
      },
    ],
  }));
}

const stoppedWorkAgent = {
  id: 'agent-svc-42',
  issueId: 'SVC-42',
  workspace: '/repos/service/workspaces/feature-svc-42',
  model: 'claude-sonnet-5',
  role: 'work',
  status: 'stopped',
  startedAt: '2026-12-21T00:00:00.000Z',
} as const;

let odb: OverdeckTestDb;

beforeEach(() => {
  odb = setupOverdeckTestDb();
});

afterEach(() => {
  teardownOverdeckTestDb(odb);
});

describe('relaunching an agent of an issue with adopted PRs (PAN-6983)', () => {
  it('refuses to resume a stopped work agent', async () => {
    writeRecord();
    saveAgentStateSync(stoppedWorkAgent as never);
    expect(await resumeAgent('agent-svc-42', 'review feedback')).toEqual({ success: false, error: REFUSAL });
  });

  it('refuses to restart a work agent before any other step', async () => {
    writeRecord();
    const detectPendingOperatorDecision = vi.fn(async () => null);
    const result = await restartAgent('agent-svc-42', { graceful: false }, {
      getAgentStateSync: vi.fn(() => stoppedWorkAgent as never),
      detectPendingOperatorDecision,
      logAgentLifecycleSync: vi.fn(),
    });
    expect(result).toEqual({ success: false, error: REFUSAL });
    expect(detectPendingOperatorDecision).not.toHaveBeenCalled();
  });

  it('applies to work and strike agents only, and refuses when the record cannot be read', () => {
    writeRecord();
    expect(adoptedRelaunchRefusal({ issueId: 'SVC-42', role: 'strike' })).toBe(REFUSAL);
    expect(adoptedRelaunchRefusal({ issueId: 'SVC-42', role: 'review' })).toBeNull();
    expect(adoptedRelaunchRefusal({ role: 'work' })).toBeNull();
    expect(adoptedRelaunchRefusal({ issueId: 'SVC-7', role: 'work' })).toBeNull();

    writeRecord('{not json');
    expect(adoptedRelaunchRefusal({ issueId: 'SVC-42', role: 'work' })).toMatch(/^Cannot relaunch an agent for SVC-42: Membership of SVC-42 is incomplete/);
  });
});
