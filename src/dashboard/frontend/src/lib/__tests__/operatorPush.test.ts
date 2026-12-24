/**
 * PAN-7128 WI-21: operator-push waits in the derived issue state become one
 * blocking Needs-you decision each, and leave when the wait closes.
 */
import { describe, expect, it } from 'vitest';
import type { DerivedIssueState, DerivedOperatorPush } from '@overdeck/contracts';

import { describePendingInput } from '../pendingInput';
import { operatorPushCommand, operatorPushDecisions } from '../operatorPush';
import { isBlockingDecision } from '../useDecisions';

const wait: DerivedOperatorPush = {
  status: 'push',
  at: '2026-12-23T10:00:00Z',
  fix: 'Ready, waiting for your push: 2 commit(s) on feature/pan-7 in /ws.',
  repos: [{ repoKey: 'app', path: '/ws', branch: 'feature/pan-7', commitCount: 2, commits: [{ sha: 'abc12345ff', subject: 'feat: one' }], pushCommand: 'git -C /ws push --force-with-lease=feature/pan-7:abc0 origin HEAD:feature/pan-7' }],
};

const state = (overrides: Partial<DerivedIssueState> = {}): DerivedIssueState => ({ issueId: 'PAN-7', state: 'working', ...overrides });

describe('operatorPushDecisions (PAN-7128)', () => {
  it('makes one blocking row labelled Waiting for your push per waiting issue (ac1)', () => {
    const decisions = operatorPushDecisions({ 'PAN-7': state({ attention: 'awaiting-push', operatorPush: wait }), 'PAN-8': state({ issueId: 'PAN-8' }) }, new Map([['PAN-7', 'Fix the board']]));
    expect(decisions).toEqual([expect.objectContaining({
      id: 'operator-push:PAN-7', issueId: 'PAN-7', kinds: ['awaitingPush'], since: wait.at, blocking: true, operatorPush: wait,
    })]);
    expect(decisions[0]?.label).toContain('PAN-7');
    expect(describePendingInput(decisions[0]!.kinds)).toBe('Waiting for your push');
    expect(isBlockingDecision(['awaitingPush'])).toBe(true);
  });

  it('drops the row once the store no longer carries the wait (ac4)', () => {
    expect(operatorPushDecisions({ 'PAN-7': state({ operatorPush: wait }) }, new Map())).toHaveLength(1);
    expect(operatorPushDecisions({ 'PAN-7': state() }, new Map())).toEqual([]);
  });

  it('builds the push command pan done printed', () => {
    expect(operatorPushCommand(wait.repos[0]!)).toBe('git -C /ws push --force-with-lease=feature/pan-7:abc0 origin HEAD:feature/pan-7');
  });
});
