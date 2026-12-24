/** PAN-7255: a project counts as known only after its issue states were derived once. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  expectIssueStates, ISSUE_STATES_WAIT_MS, issueStateGaps, noteIssueStatesFailed, noteIssueStatesKnown, resetIssueStatesKnownForTests,
} from '../issue-states-known.js';

const projects = ['b', 'a', 'c'].map((key) => ({ key, config: { path: `/p/${key}`, name: key.toUpperCase() } }));
const keys = () => {
  const { waiting, failed } = issueStateGaps(projects);
  return { waiting: waiting.map(({ key }) => key), failed: failed.map(({ key }) => key) };
};

describe('issueStateGaps', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); });
  afterEach(() => { resetIssueStatesKnownForTests(); vi.useRealTimers(); });

  it('lists the projects with issues until their states are known, and a failing one apart, with their names', () => {
    expect(keys()).toEqual({ waiting: [], failed: [] });
    expectIssueStates(['/p/a', '/p/b', '/p/not-registered']);
    expect(issueStateGaps(projects).waiting).toEqual([{ key: 'a', name: 'A' }, { key: 'b', name: 'B' }]);
    noteIssueStatesKnown('/p/a');
    noteIssueStatesFailed('/p/b');
    expect(keys()).toEqual({ waiting: [], failed: ['b'] });
    // The next try does not make it "waiting" again, and a failure does not make a known project unknown.
    expectIssueStates(['/p/a', '/p/b']);
    noteIssueStatesFailed('/p/a');
    expect(keys()).toEqual({ waiting: [], failed: ['b'] });
    noteIssueStatesKnown('/p/b');
    expect(keys()).toEqual({ waiting: [], failed: [] });
  });

  it('counts a project without any answer as unread after 60 s, and as known when the answer still comes', () => {
    expectIssueStates(['/p/a']);
    vi.advanceTimersByTime(ISSUE_STATES_WAIT_MS - 1);
    expectIssueStates(['/p/a']);
    expect(keys()).toEqual({ waiting: ['a'], failed: [] });
    vi.advanceTimersByTime(1);
    expect(keys()).toEqual({ waiting: [], failed: ['a'] });
    noteIssueStatesKnown('/p/a');
    expect(keys()).toEqual({ waiting: [], failed: [] });
  });
});
