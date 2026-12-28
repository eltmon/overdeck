/** PAN-7684: the rule that all periodic checks ask. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../projects.js', () => ({ resolveProjectFromIssueSync: (id: string) => (id.startsWith('A-') ? { projectKey: 'a' } : null) }));

import { isIssueResting } from '../resting-issue.js';
import {
  currentResting, isLinearResting, isProjectResting, isRepositoryResting, NOTHING_RESTS, onWoken, setResting, withoutResting,
} from '../resting.js';

const MINUTE = 60_000;

beforeEach(() => {
  vi.useFakeTimers();
  setResting(NOTHING_RESTS, 0);
});
afterEach(() => { vi.useRealTimers(); });

describe('what rests (PAN-7684)', () => {
  it('answers by key, by repository in any case, and by the project of an issue', () => {
    expect([isProjectResting('a'), isRepositoryResting('o/a'), isLinearResting(), isIssueResting('A-1')]).toEqual([false, false, false, false]);
    setResting({ projects: ['a'], repositories: ['O/a'], linear: true }, MINUTE);
    expect([isProjectResting('a'), isRepositoryResting('o/A'), isLinearResting(), isIssueResting('A-1')]).toEqual([true, true, true, true]);
    expect([isProjectResting('A'), isRepositoryResting('o/b'), isIssueResting('B-1')]).toEqual([false, false, false]);
    expect(withoutResting([{ key: 'a' }, { key: 'b' }])).toEqual([{ key: 'b' }]);
  });

  it('after its time nothing rests', () => {
    setResting({ projects: ['a'], repositories: ['o/a'], linear: true }, MINUTE);
    vi.advanceTimersByTime(MINUTE - 1);
    expect(isProjectResting('a')).toBe(true);
    vi.advanceTimersByTime(1);
    expect([isProjectResting('a'), isRepositoryResting('o/a'), isLinearResting(), isIssueResting('A-1')]).toEqual([false, false, false, false]);
    expect(currentResting()).toEqual(NOTHING_RESTS);
    expect(withoutResting([{ key: 'a' }])).toEqual([{ key: 'a' }]);
  });

  it('names what woke, once', () => {
    const woken = vi.fn();
    const stop = onWoken(woken);
    setResting({ projects: ['a', 'b'], repositories: ['o/a', 'o/b'], linear: false }, MINUTE);
    setResting({ projects: ['a', 'b'], repositories: ['O/A', 'o/b'], linear: false }, MINUTE);
    expect(woken).not.toHaveBeenCalled();
    setResting({ projects: ['b'], repositories: ['o/b'], linear: false }, MINUTE);
    setResting({ projects: ['b'], repositories: ['o/b'], linear: false }, MINUTE);
    expect(woken.mock.calls).toEqual([[{ projects: ['a'], repositories: ['O/A'] }]]);
    stop();
    setResting(NOTHING_RESTS, MINUTE);
    expect(woken).toHaveBeenCalledTimes(1);
  });
});
