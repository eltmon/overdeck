/**
 * PAN-7130: retireIssueWorkspaceRow archives an issue's row once its folder
 * is gone, never deletes it, and never treats an unmounted disk (the
 * folder's parent also missing) as the folder being gone.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getWorkspaceForIssue: vi.fn((): { id: string; name: string; path: string } | null => null),
  archiveWorkspace: vi.fn(async () => {}),
}));

vi.mock('../resolver.js', () => ({ getWorkspaceForIssue: mocks.getWorkspaceForIssue }));
vi.mock('../writer.js', () => ({ archiveWorkspace: mocks.archiveWorkspace }));

import { retireIssueWorkspaceRow } from '../retire-issue-row.js';

describe('retireIssueWorkspaceRow (PAN-7130)', () => {
  let root: string;

  beforeEach(() => {
    vi.clearAllMocks();
    root = mkdtempSync(join(tmpdir(), 'pan-7130-retire-row-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('archives the row and returns its name when the folder is gone and the parent exists', async () => {
    const path = join(root, 'feature-pan-1');
    mocks.getWorkspaceForIssue.mockReturnValue({ id: 'ws-1', name: 'feature-pan-1', path });

    const name = await retireIssueWorkspaceRow('PAN-1');

    expect(mocks.archiveWorkspace).toHaveBeenCalledWith('ws-1');
    expect(name).toBe('feature-pan-1');
  });

  it('returns null and does not archive when the folder still exists', async () => {
    const path = join(root, 'feature-pan-2');
    mkdirSync(path);
    mocks.getWorkspaceForIssue.mockReturnValue({ id: 'ws-2', name: 'feature-pan-2', path });

    expect(await retireIssueWorkspaceRow('PAN-2')).toBeNull();
    expect(mocks.archiveWorkspace).not.toHaveBeenCalled();
  });

  it('returns null and does not archive when there is no row', async () => {
    mocks.getWorkspaceForIssue.mockReturnValue(null);

    expect(await retireIssueWorkspaceRow('PAN-3')).toBeNull();
    expect(mocks.archiveWorkspace).not.toHaveBeenCalled();
  });

  it('(unmounted disk) returns null and does not archive when the folder\'s parent is also missing', async () => {
    const path = join(root, 'unmounted-volume', 'feature-pan-4');
    mocks.getWorkspaceForIssue.mockReturnValue({ id: 'ws-4', name: 'feature-pan-4', path });

    expect(await retireIssueWorkspaceRow('PAN-4')).toBeNull();
    expect(mocks.archiveWorkspace).not.toHaveBeenCalled();
  });

  it('returns null, never throwing, when the resolver throws', async () => {
    mocks.getWorkspaceForIssue.mockImplementation(() => { throw new Error('db unavailable'); });

    expect(await retireIssueWorkspaceRow('PAN-5')).toBeNull();
  });
});
