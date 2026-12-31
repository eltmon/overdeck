/** PAN-7396: a changed pull request in the local GitHub state refreshes its issue, and an unchanged one does not. */
import { afterEach, describe, expect, it, vi } from 'vitest';

const roles = vi.hoisted(() => ({ ticketsOnly: false, isMember: false }));
vi.mock('../tracker-config.js', async (original) => ({ ...await original<object>(), webhookRepositoryRole: () => ({ code: !roles.ticketsOnly, tickets: true }) }));
vi.mock('../../../../lib/webhook-handlers.js', async (original) => ({ ...await original<object>(), isPolyrepoMemberRepository: async () => roles.isMember }));

import type { LocalPullRequest } from '../../../../lib/github-state/local-state.js';
import { setGitHubLocalState } from '../../../../lib/github-state/local-state.js';
import { localStateFrom } from '../../../../lib/github-state/local-view.js';
import { startPrStateFreshness } from '../pr-state-freshness.js';

let withdraw = (): void => undefined;
afterEach(() => { withdraw(); Object.assign(roles, { ticketsOnly: false, isMember: false }); });

const pr = (number: number, headBranch: string, version: number, fromFork = false) => ({ key: { host: 'github.com', repository: 'o/r', number }, headBranch, version, fromFork }) as LocalPullRequest;

describe('startPrStateFreshness', () => {
  it('names the issues of the pull requests that changed, and nothing while a repository is unknown', () => {
    let open: LocalPullRequest[] | null = null;
    let finished: LocalPullRequest[] = [];
    let changed: (repositories: readonly string[]) => void = () => undefined;
    const answer = <T>(value: T) => ({ value, confirmedAt: 1, restored: false });
    withdraw = setGitHubLocalState(localStateFrom(() => ({ open: open && answer(open), finished: answer(finished), issuesChangedAt: null, defaultBranch: null }), {
      refresh: async () => undefined, hold: () => () => undefined, onChange: (listener) => { changed = listener; return () => undefined; },
    }));
    const note = vi.fn();
    startPrStateFreshness(note);
    changed(['o/r']);
    expect(note).not.toHaveBeenCalled();
    open = [pr(1, 'feature/pan-1', 1), pr(2, 'main-fix', 1), pr(3, 'feature/pan-3', 1, true)];
    changed(['o/r']);
    expect(note).toHaveBeenLastCalledWith('o/r', ['PAN-1'], 'github-state', 'pr-state');
    changed(['o/r']);
    expect(note).toHaveBeenCalledTimes(1);
    open = [pr(2, 'main-fix', 1), pr(3, 'feature/pan-3', 1, true)];
    finished = [pr(1, 'feature/pan-1', 2)];
    changed(['o/r']);
    expect(note).toHaveBeenCalledTimes(2);
    expect(note).toHaveBeenLastCalledWith('o/r', ['PAN-1'], 'github-state', 'pr-state');
  });

  it.each([[false, 0], [true, 1]])('takes no issue from a branch of a repository that has only tickets, unless it is a checkout: %s (PAN-8020)', async (isMember, calls) => {
    Object.assign(roles, { ticketsOnly: true, isMember });
    let changed: (repositories: readonly string[]) => void = () => undefined;
    const answer = <T>(value: T) => ({ value, confirmedAt: 1, restored: false });
    withdraw = setGitHubLocalState(localStateFrom(() => ({ open: answer([pr(12, 'feature/abc-12', 1)]), finished: answer([]), issuesChangedAt: null, defaultBranch: null }), {
      refresh: async () => undefined, hold: () => () => undefined, onChange: (listener) => { changed = listener; return () => undefined; },
    }));
    const note = vi.fn();
    startPrStateFreshness(note);
    changed(['o/tickets']);
    await new Promise((resolve) => setImmediate(resolve));
    expect(note).toHaveBeenCalledTimes(calls);
  });
});
