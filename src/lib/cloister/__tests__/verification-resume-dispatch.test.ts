import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { confirmResumedDispatch } from '../verification-resume-dispatch.js';
import { readPipelineJournal } from '../pipeline-journal.js';

const mocks = vi.hoisted(() => ({ askIssueState: vi.fn<(issueId: string) => Promise<'open' | 'closed' | 'unknown'>>() }));
vi.mock('../issue-closed.js', () => ({ askIssueState: mocks.askIssueState }));

beforeEach(() => { mocks.askIssueState.mockReset().mockResolvedValue('open'); });

// PAN-5881: confirmResumedDispatch used to overwrite whatever `dirtyError()`
// reported with the fixed string "the working tree has uncommitted changes",
// which hid an unreadable-tree failure (e.g. a polyrepo wrapper directory
// that isn't a git repo) as if it were ordinary uncommitted dirt.
describe('confirmResumedDispatch (PAN-5881)', () => {
  it('confirms dispatch when the dirty check reports a clean tree', async () => {
    const workspacePath = mkdtempSync(join(tmpdir(), 'resume-dispatch-clean-'));
    try {
      await expect(
        confirmResumedDispatch('PAN-TEST-CLEAN', workspacePath, async () => null),
      ).resolves.toBe(true);
      expect(readPipelineJournal(workspacePath)).toHaveLength(0);
    } finally {
      rmSync(workspacePath, { recursive: true, force: true });
    }
  });

  it('journals the dirty check\'s own reason rather than a fixed string', async () => {
    const workspacePath = mkdtempSync(join(tmpdir(), 'resume-dispatch-dirty-'));
    try {
      const specificReason = 'Could not read the working tree at /workspace/api: fatal: not a git repository';

      const confirmed = await confirmResumedDispatch(
        'PAN-TEST-DIRTY',
        workspacePath,
        async () => specificReason,
      );
      expect(confirmed).toBe(false);

      const entries = readPipelineJournal(workspacePath);
      const last = entries[entries.length - 1];
      expect(last?.type).toBe('review.resume-declined');
      expect(last?.data).toMatchObject({ reason: specificReason });
    } finally {
      rmSync(workspacePath, { recursive: true, force: true });
    }
  });
});
