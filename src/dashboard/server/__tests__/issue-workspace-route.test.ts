/**
 * PAN-6709 D5: `GET /api/issues/:id/workspace` body. Pure tests over an
 * injected lookup, so no database is opened.
 */
import { describe, expect, it, vi } from 'vitest';

import type { WorkspaceRow } from '../../../lib/workspaces/types.js';
import { issueWorkspaceBody } from '../routes/issue-workspace.js';

function row(overrides: Partial<WorkspaceRow> = {}): WorkspaceRow {
  return {
    id: '3f2a9c1e-0000-4000-8000-000000000001',
    projectId: 'overdeck',
    kind: 'issue',
    origin: 'pipeline',
    name: 'feature-pan-6709',
    path: '/home/someone/Projects/overdeck/workspaces/feature-pan-6709',
    branchName: 'feature/pan-6709',
    parentBranch: 'main',
    parentBranchGuessed: false,
    isGitRepository: true,
    issueId: 'PAN-6709',
    layoutConfig: null,
    runCommand: null,
    isFavorite: false,
    isArchived: false,
    title: null,
    createdAt: 1,
    lastAccessedAt: 2,
    ...overrides,
  };
}

describe('issueWorkspaceBody', () => {
  it('looks a lower-case issue id up upper-cased', () => {
    const lookup = vi.fn<(id: string) => WorkspaceRow | null>(() => null);
    issueWorkspaceBody('pan-6709', lookup);
    expect(lookup).toHaveBeenCalledWith('PAN-6709');
  });

  it('maps a row to its id, name and git flag only, never the path', () => {
    const body = issueWorkspaceBody('PAN-6709', () => row({ isGitRepository: false }));
    expect(body).toEqual({
      workspace: { id: '3f2a9c1e-0000-4000-8000-000000000001', name: 'feature-pan-6709', isGitRepository: false },
    });
    expect(JSON.stringify(body)).not.toContain('/home/');
  });

  it('returns a null workspace when the issue has no row', () => {
    expect(issueWorkspaceBody('PAN-1', () => null)).toEqual({ workspace: null });
  });
});
