/** PAN-7255: a project counts as known only after its issue states were derived once. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { beginFullRead, ISSUE_STATES_WAIT_MS, issueStateGaps, NOT_A_FULL_READ, noteCheckedProjects, resetIssueStatesKnownForTests } from '../issue-states-known.js';
import { NOTHING_RESTS, setResting } from '../../../../lib/projects/resting.js';

const projects = ['b', 'a', 'c'].map((key) => ({ key, config: { name: key.toUpperCase() } }));
const keys = () => {
  const { waiting, failed } = issueStateGaps(projects);
  return { waiting: waiting.map(({ key }) => key), failed: failed.map(({ key }) => key) };
};

describe('issueStateGaps', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); });
  afterEach(() => { resetIssueStatesKnownForTests(); vi.useRealTimers(); });

  it('lists the projects of a full read until their states are known, and a failing one apart, with their names', () => {
    expect(keys()).toEqual({ waiting: [], failed: [] });
    const read = beginFullRead(['a', 'b', 'not-registered']);
    expect(issueStateGaps(projects).waiting).toEqual([{ key: 'a', name: 'A' }, { key: 'b', name: 'B' }]);
    read.known('a');
    read.failed('b');
    expect(keys()).toEqual({ waiting: [], failed: ['b'] });
    // The next read does not make it "waiting" again, and a failure does not make a known project unknown.
    const next = beginFullRead(['a', 'b']);
    next.started('b');
    next.failed('a');
    expect(keys()).toEqual({ waiting: [], failed: ['b'] });
    next.known('b');
    expect(keys()).toEqual({ waiting: [], failed: [] });
  });

  it('lists a project that was not checked lately once, and not while its states are not known (PAN-7680)', () => {
    const read = beginFullRead(['a', 'b', 'c']);
    read.failed('b');
    read.known('c');
    noteCheckedProjects({ old: ['a', 'b', 'c', 'not-registered'], unreadable: ['b'] });
    expect(issueStateGaps(projects)).toEqual({ waiting: [{ key: 'a', name: 'A' }], failed: [{ key: 'b', name: 'B' }], old: [{ key: 'c', name: 'C' }], unreadable: [] });
    read.known('a');
    read.known('b');
    expect(issueStateGaps(projects)).toEqual({ waiting: [], failed: [], old: [{ key: 'a', name: 'A' }, { key: 'c', name: 'C' }], unreadable: [{ key: 'b', name: 'B' }] });
    noteCheckedProjects({ old: [], unreadable: [] });
    expect(issueStateGaps(projects)).toEqual({ waiting: [], failed: [], old: [], unreadable: [] });
  });

  it('learns nothing from a refresh of single issues', () => {
    beginFullRead(['a', 'b']).failed('b');
    for (const key of ['a', 'b', 'c']) { NOT_A_FULL_READ.started(key); NOT_A_FULL_READ.known(key); NOT_A_FULL_READ.failed(key); }
    expect(keys()).toEqual({ waiting: ['a'], failed: ['b'] });
  });

  it('counts a project whose read gives no answer for 60 s as unread, but not one that waits its turn', () => {
    const read = beginFullRead(['a', 'b']);
    read.started('a');
    vi.advanceTimersByTime(ISSUE_STATES_WAIT_MS - 1);
    expect(keys()).toEqual({ waiting: ['a', 'b'], failed: [] });
    // Another full read that starts meanwhile does not begin the 60 s again.
    beginFullRead(['a', 'b']).started('a');
    vi.advanceTimersByTime(1);
    expect(keys()).toEqual({ waiting: ['b'], failed: ['a'] });
    read.known('a');
    read.started('b');
    expect(keys()).toEqual({ waiting: ['b'], failed: [] });
  });
});

it('a project that rests is in no list, because nothing would ever take it out (PAN-7684)', () => {
  setResting({ projects: ['b'], repositories: [], linear: false }, 24 * 60 * 60_000);
  try {
    beginFullRead(['a', 'b']);
    expect(issueStateGaps(projects).waiting).toEqual([{ key: 'a', name: 'A' }]);
  } finally {
    setResting(NOTHING_RESTS, 0);
    resetIssueStatesKnownForTests();
  }
});
