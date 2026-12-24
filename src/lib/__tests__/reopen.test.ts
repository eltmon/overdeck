import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { openDatabase, type SqliteDatabase } from '../database/driver.js';
import { readPipelineJournal } from '../cloister/pipeline-journal.js';

const mocks = vi.hoisted(() => ({
  resolveProjectFromIssueSync: vi.fn(),
  appendContinueSessionEntryForIssue: vi.fn(),
  clearIssueClosedCache: vi.fn(),
  db: { current: null as SqliteDatabase | null },
}));

vi.mock('../projects.js', () => ({
  resolveProjectFromIssueSync: mocks.resolveProjectFromIssueSync,
}));

vi.mock('../xbrief/lifecycle-io.js', () => ({
  appendContinueSessionEntryForIssue: mocks.appendContinueSessionEntryForIssue,
}));

vi.mock('../cloister/issue-closed.js', () => ({
  clearIssueClosedCache: mocks.clearIssueClosedCache,
}));

// PAN-6519: the delivery fact store writes to an in-memory database, or fails.
vi.mock('../overdeck/infra.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../overdeck/infra.js')>(),
  getOverdeckDatabase: () => {
    if (!mocks.db.current) throw new Error('database unavailable');
    return mocks.db.current;
  },
}));

import { ensureDeliveryFactsTableSync } from '../overdeck/infra.js';
import { reopenWorkspaceState } from '../reopen.js';

function reopenedFacts(issueId: string): number {
  return mocks.db.current!.prepare(
    "SELECT COUNT(*) AS n FROM delivery_facts WHERE kind = 'reopened' AND issue_id = ?",
  ).get<{ n: number }>(issueId)?.n ?? 0;
}

describe('reopenWorkspaceState', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolveProjectFromIssueSync.mockReturnValue({ projectPath: '/tmp/project' });
    mocks.db.current = openDatabase(':memory:');
    ensureDeliveryFactsTableSync(mocks.db.current);
  });

  it('reports continueFileUpdated: false when the adapter finds no workspace worktree (ac5)', async () => {
    mocks.appendContinueSessionEntryForIssue.mockReturnValue(false);

    const result = await reopenWorkspaceState('PAN-1919', null, { reason: 'ready-again' });

    expect(result.continueFileUpdated).toBe(false);
    expect(mocks.clearIssueClosedCache).toHaveBeenCalledWith('PAN-1919');
  });

  it('reports continueFileUpdated: true when the adapter writes the session entry', async () => {
    mocks.appendContinueSessionEntryForIssue.mockReturnValue(true);

    const result = await reopenWorkspaceState('PAN-1919', null, { reason: 'ready-again' });

    expect(result.continueFileUpdated).toBe(true);
  });

  it('reports continueFileUpdated: false when the issue has no resolvable project', async () => {
    mocks.resolveProjectFromIssueSync.mockReturnValue(null);

    const result = await reopenWorkspaceState('PAN-1919', null, {});

    expect(result.continueFileUpdated).toBe(false);
    expect(mocks.appendContinueSessionEntryForIssue).not.toHaveBeenCalled();
  });

  it('records one reopened delivery fact (PAN-6519)', async () => {
    mocks.appendContinueSessionEntryForIssue.mockReturnValue(true);

    await reopenWorkspaceState('PAN-1', null, {});

    expect(reopenedFacts('PAN-1')).toBe(1);
  });

  it('returns the same result when the delivery fact store fails (PAN-6519)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mocks.db.current = null;
    mocks.appendContinueSessionEntryForIssue.mockReturnValue(true);

    const result = await reopenWorkspaceState('PAN-1', null, { reason: 'again' });

    expect(result).toEqual({ continueFileUpdated: true, reason: 'again' });
    expect(warn).toHaveBeenCalledWith('[delivery-facts] could not record reopened for PAN-1');
    warn.mockRestore();
  });

  // CodeRabbit (thread 5039870494): reopening must invalidate a prior close-out
  // completion when the workspace (and its journal) still exists to record it.
  describe('with a real workspace (close_out.remove_workspace: false)', () => {
    let workspacePath: string;

    beforeEach(() => {
      workspacePath = mkdtempSync(join(tmpdir(), 'reopen-reset-'));
    });

    afterEach(() => {
      rmSync(workspacePath, { recursive: true, force: true });
    });

    it('appends a reopen.reset journal entry', async () => {
      mocks.appendContinueSessionEntryForIssue.mockReturnValue(true);

      await reopenWorkspaceState('PAN-7108', workspacePath, { reason: 'ready-again' });

      const entries = readPipelineJournal(workspacePath);
      expect(entries.some((e) => e.type === 'reopen.reset' && e.issueId === 'PAN-7108')).toBe(true);
    });

    it('appends no journal entry when there is no workspace', async () => {
      mocks.appendContinueSessionEntryForIssue.mockReturnValue(true);

      await reopenWorkspaceState('PAN-7108', null, { reason: 'ready-again' });

      expect(readPipelineJournal(workspacePath)).toEqual([]);
    });
  });
});
