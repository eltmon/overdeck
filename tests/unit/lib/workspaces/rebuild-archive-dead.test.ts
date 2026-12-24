/**
 * PAN-5233 (FR-10, D-7): `pan admin db rebuild-workspaces` archives — never
 * deletes — issue-kind workspace rows whose worktree directory is gone,
 * skipping rows too young to have finished `git worktree add` yet, and
 * mutates nothing under --dry-run.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const EACCES_PATH = '/pan-5233-eacces-path';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    stat: (path: string, ...rest: unknown[]) => {
      if (path === EACCES_PATH) {
        const error = new Error('EACCES: permission denied') as NodeJS.ErrnoException;
        error.code = 'EACCES';
        return Promise.reject(error);
      }
      return (actual.stat as (...args: unknown[]) => Promise<unknown>)(path, ...rest);
    },
  };
});

import { archiveDeadIssueWorkspaces, reconcileWorkspacesAtBoot } from '../../../../src/lib/workspaces/rebuild.js';
import { archiveWorkspace, createWorkspace, upsertProjectFromConfig } from '../../../../src/lib/workspaces/writer.js';
import { getWorkspaceById } from '../../../../src/lib/workspaces/resolver.js';
import { closeMemoryFtsDatabases } from '../../../../src/lib/memory/fts-db.js';
import { resolveMemoryRoot } from '../../../../src/lib/memory/paths.js';
import { setupOverdeckTestDb, teardownOverdeckTestDb, type OverdeckTestDb } from '../../../helpers/overdeck-test-db.js';

let odb: OverdeckTestDb;
let workspaceDir: string;
const NOW = 1_700_000_000_000;

async function seedIssueWorkspace(name: string, issueId: string, createdAt: number, makeDir: boolean): Promise<string> {
  const path = join(workspaceDir, name);
  if (makeDir) mkdirSync(path, { recursive: true });
  return createWorkspace({ projectId: 'overdeck', kind: 'issue', name, path, issueId, createdAt });
}

beforeEach(() => {
  odb = setupOverdeckTestDb();
  workspaceDir = mkdtempSync(join(tmpdir(), 'pan-5233-archive-dead-'));
  upsertProjectFromConfig('overdeck', { name: 'Overdeck', path: '/repo/overdeck' });
});

afterEach(() => {
  closeMemoryFtsDatabases();
  teardownOverdeckTestDb(odb);
  rmSync(workspaceDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('archiveDeadIssueWorkspaces (PAN-5233 FR-10)', () => {
  it('keeps a row whose directory exists', async () => {
    const alive = await seedIssueWorkspace('feature-pan-alive', 'PAN-ALIVE', NOW - 20 * 60 * 1000, true);

    const result = await archiveDeadIssueWorkspaces({ now: NOW });

    expect(result.archived).toBe(0);
    expect(result.skipped).toBe(1);
    expect(getWorkspaceById(alive)?.isArchived).toBe(false);
  });

  it('archives a row whose directory is missing', async () => {
    const dead = await seedIssueWorkspace('feature-pan-dead', 'PAN-DEAD', NOW - 20 * 60 * 1000, false);

    const result = await archiveDeadIssueWorkspaces({ now: NOW });

    expect(result.archived).toBe(1);
    expect(result.archivedIds).toEqual([dead]);
    expect(getWorkspaceById(dead)?.isArchived).toBe(true);
  });

  it('skips a missing-directory row created less than 10 minutes before now', async () => {
    const young = await seedIssueWorkspace('feature-pan-young', 'PAN-YOUNG', NOW - 5 * 60 * 1000, false);

    const result = await archiveDeadIssueWorkspaces({ now: NOW });

    expect(result.archived).toBe(0);
    expect(result.skipped).toBe(1);
    expect(getWorkspaceById(young)?.isArchived).toBe(false);
  });

  it('reports archived under --dry-run and leaves isArchived false', async () => {
    const dead = await seedIssueWorkspace('feature-pan-dead', 'PAN-DEAD', NOW - 20 * 60 * 1000, false);

    const result = await archiveDeadIssueWorkspaces({ now: NOW, dryRun: true });

    expect(result.archived).toBe(1);
    expect(result.archivedIds).toEqual([dead]);
    expect(getWorkspaceById(dead)?.isArchived).toBe(false);
  });

  it('does not re-scan an already-archived row', async () => {
    const dead = await seedIssueWorkspace('feature-pan-dead', 'PAN-DEAD', NOW - 20 * 60 * 1000, false);
    await archiveWorkspace(dead);

    const result = await archiveDeadIssueWorkspaces({ now: NOW });

    expect(result.scanned).toBe(0);
    expect(result.archived).toBe(0);
  });

  it('skips a dead row whose parent directory is also missing, as from an unmounted disk (PAN-7130)', async () => {
    const path = join(workspaceDir, 'unmounted-volume', 'feature-pan-dead');
    const dead = await createWorkspace({
      projectId: 'overdeck', kind: 'issue', name: 'feature-pan-dead', path, issueId: 'PAN-DEAD', createdAt: NOW - 20 * 60 * 1000,
    });

    const result = await archiveDeadIssueWorkspaces({ now: NOW });

    expect(result.archived).toBe(0);
    expect(result.skipped).toBe(1);
    expect(getWorkspaceById(dead)?.isArchived).toBe(false);
  });

  it('rethrows a permission error from stat instead of treating it as absence (CodeRabbit)', async () => {
    const guarded = await createWorkspace({
      projectId: 'overdeck', kind: 'issue', name: 'feature-pan-guarded', path: EACCES_PATH, issueId: 'PAN-GUARDED', createdAt: NOW - 20 * 60 * 1000,
    });

    await expect(archiveDeadIssueWorkspaces({ now: NOW })).rejects.toThrow(/EACCES/);
    expect(getWorkspaceById(guarded)?.isArchived).toBe(false);
  });
});

describe('reconcileWorkspacesAtBoot (PAN-7130)', () => {
  const REAL_DEAD_AGE_MS = 20 * 60 * 1000;

  it('archives a dead row older than 10 minutes with an existing parent (ac2)', async () => {
    const dead = await seedIssueWorkspace('feature-pan-dead', 'PAN-DEAD', Date.now() - REAL_DEAD_AGE_MS, false);

    await reconcileWorkspacesAtBoot();

    expect(getWorkspaceById(dead)?.isArchived).toBe(true);
  });

  it('moves a legacy issue-keyed memory home to the workspace id and archives the dead row (ac3)', async () => {
    const dead = await createWorkspace({
      projectId: 'overdeck', kind: 'issue', name: 'feature-pan-5500', path: join(workspaceDir, 'feature-pan-5500'), issueId: 'PAN-5500', createdAt: Date.now() - REAL_DEAD_AGE_MS,
    });
    const legacyDir = join(resolveMemoryRoot('overdeck'), 'PAN-5500');
    await mkdir(legacyDir, { recursive: true });

    await reconcileWorkspacesAtBoot();

    expect(existsSync(legacyDir)).toBe(false);
    expect(existsSync(join(resolveMemoryRoot('overdeck'), dead))).toBe(true);
    expect(getWorkspaceById(dead)?.isArchived).toBe(true);
  });

  it('logs a warning and resolves when the archive pass throws (ac4)', async () => {
    const guarded = await createWorkspace({
      projectId: 'overdeck', kind: 'issue', name: 'feature-pan-guarded', path: EACCES_PATH, issueId: 'PAN-GUARDED-2', createdAt: Date.now() - REAL_DEAD_AGE_MS,
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(reconcileWorkspacesAtBoot()).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledWith('[workspaces] dead-row archive pass failed:', expect.stringContaining('EACCES'));
    expect(getWorkspaceById(guarded)?.isArchived).toBe(false);
  });
});
