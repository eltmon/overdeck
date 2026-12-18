/**
 * PAN-6131: `pan task push` pushes the workspace the command runs in: the issue's feature
 * workspace, or its `-strike` or `-slot-<n>` sibling, found from the working directory.
 */
import { describe, expect, it } from 'vitest';

import { issueWorkspaceFromCwd } from '../task-push.js';

const PROJECT = '/srv/proj';

describe('issueWorkspaceFromCwd (PAN-6131)', () => {
  it.each([
    ['/srv/proj/workspaces/feature-pan-61', '/srv/proj/workspaces/feature-pan-61'],
    ['/srv/proj/workspaces/feature-pan-61/api/src', '/srv/proj/workspaces/feature-pan-61'],
    ['/srv/proj/workspaces/feature-pan-61-strike', '/srv/proj/workspaces/feature-pan-61-strike'],
    ['/srv/proj/workspaces/feature-pan-61-slot-2/fe', '/srv/proj/workspaces/feature-pan-61-slot-2'],
  ])('%s -> %s', (cwd, expected) => {
    expect(issueWorkspaceFromCwd(PROJECT, 'PAN-61', cwd)).toBe(expected);
  });

  it.each([
    '/srv/proj/workspaces/feature-pan-6131',
    '/srv/proj/workspaces/feature-pan-61-evil',
    '/srv/proj',
    '/srv/other/workspaces/feature-pan-61',
  ])('finds no workspace for %s', (cwd) => {
    expect(issueWorkspaceFromCwd(PROJECT, 'PAN-61', cwd)).toBeNull();
  });
});
