/**
 * PAN-7128 WI-21: the operator-push card shows the fix text, each
 * repository's branch and commits, and copies the push command.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { DerivedOperatorPush } from '@overdeck/contracts';

import { OperatorPushCard } from '../OperatorPushCard';
import type { Decision } from '../../lib/useDecisions';

const pushWait: DerivedOperatorPush = {
  status: 'push',
  at: '2026-12-23T10:00:00Z',
  fix: 'Ready, waiting for your push: 2 commit(s) on feature/pan-7 in /ws.',
  repos: [{
    repoKey: 'app', path: '/ws', branch: 'feature/pan-7', commitCount: 2, pushCommand: 'git -C /ws push --force-with-lease=feature/pan-7:abc0 origin HEAD:feature/pan-7',
    commits: [{ sha: 'abc12345ff', subject: 'feat: first item' }, { sha: 'def67890aa', subject: 'feat: second item' }],
  }],
};

function decision(wait: DerivedOperatorPush): Decision {
  return { id: 'operator-push:PAN-7', source: 'agent', label: 'PAN-7: Fix the board', issueId: 'PAN-7', kinds: ['awaitingPush'], since: wait.at, blocking: true, operatorPush: wait };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('OperatorPushCard (PAN-7128)', () => {
  it('shows the issue, the fix text, the branch and the commit subjects (ac1)', () => {
    render(<OperatorPushCard decision={decision(pushWait)} />);
    expect(screen.getByText('Waiting for your push')).toBeTruthy();
    expect(screen.getByText('PAN-7: Fix the board')).toBeTruthy();
    expect(screen.getByTestId('operator-push-fix').textContent).toBe(pushWait.fix);
    const repo = screen.getByTestId('operator-push-repo').textContent ?? '';
    expect(repo).toContain('feature/pan-7');
    expect(repo).toContain('feat: first item');
    expect(repo).toContain('feat: second item');
  });

  it('copies the git push command for the repository (ac2)', async () => {
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    render(<OperatorPushCard decision={decision(pushWait)} />);
    await userEvent.click(screen.getByRole('button', { name: 'Copy push command' }));
    expect(writeText).toHaveBeenCalledWith('git -C /ws push --force-with-lease=feature/pan-7:abc0 origin HEAD:feature/pan-7');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Copied' })).toBeTruthy());
  });

  it.each([
    ['pull-request', 'Your push of feature/pan-7 arrived. Open the pull request; Overdeck links it and starts the review.'],
    ['nothing-to-push', 'Every item is closed with evidence and there is nothing to push.'],
  ] as const)('shows the %s text and no push command (ac3)', (status, fix) => {
    render(<OperatorPushCard decision={decision({ status, at: pushWait.at, fix, repos: [] })} />);
    expect(screen.getByTestId('operator-push-fix').textContent).toBe(fix);
    expect(screen.queryByRole('button', { name: 'Copy push command' })).toBeNull();
    expect(screen.queryByTestId('operator-push-repo')).toBeNull();
  });
});
