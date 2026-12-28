/** PAN-7767: what this computer knows about a closed ticket before anybody asks GitHub. */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const { workLostByRemoval, readLiveTrackerIssueState } = vi.hoisted(() => ({ workLostByRemoval: vi.fn(), readLiveTrackerIssueState: vi.fn() }));
vi.mock('../../workspaces/removal-guard.js', () => ({ workLostByRemoval }));
vi.mock('../issue-closed.js', () => ({ readLiveTrackerIssueState }));

import { isFolderKept, lookIfClosed, mayRun } from '../closed-issue-recheck.js';

let project: string;
beforeEach(() => {
  vi.clearAllMocks();
  project = mkdtempSync(join(tmpdir(), 'recheck-'));
});
afterEach(() => { rmSync(project, { recursive: true, force: true }); });

const EMPTY = { stack: false, volumes: false };
it.each([
  ['agent-pan-71', true], ['agent-pan-71-review', true], ['pan-71-item', true], ['review-PAN-71-2', true],
  ['agent-pan-711', false], ['agent-pan-7', false], ['agent-span-71', false], ['conv-pan-71', false],
])('a live name %s is one of PAN-71: %s', (name, isOne) => {
  expect(mayRun('PAN-71', EMPTY, [name])).toBe(isOne);
});

it('volumes alone run nothing; what cannot be read counts as running', () => {
  expect(mayRun('PAN-71', { stack: false, volumes: true }, [])).toBe(false);
  expect([mayRun('PAN-71', null, []), mayRun('PAN-71', { stack: true, volumes: false }, []), mayRun('PAN-71', EMPTY, null)]).toEqual([true, true, true]);
});

it('a folder is kept for the reason that would keep it from being removed, and one that is gone is not', async () => {
  workLostByRemoval.mockResolvedValue('gitignored files');
  expect(await isFolderKept(project, 'PAN-71')).toBe(false);
  expect(workLostByRemoval).not.toHaveBeenCalled();
  const folder = join(project, 'workspaces', 'feature-pan-71');
  mkdirSync(folder, { recursive: true });
  expect(await isFolderKept(project, 'PAN-71')).toBe(true);
  expect(workLostByRemoval).toHaveBeenCalledExactlyOnceWith(folder, 'PAN-71', 'merged');
  workLostByRemoval.mockResolvedValue(null);
  expect(await isFolderKept(project, 'PAN-71')).toBe(false);
});

it('a look without an answer says nothing', async () => {
  readLiveTrackerIssueState.mockResolvedValueOnce('closed').mockRejectedValueOnce(new Error('the budget for looks is used up'));
  expect([await lookIfClosed('PAN-71'), await lookIfClosed('PAN-71')]).toEqual(['closed', null]);
});
