/** PAN-7255: a project counts as known only after its issue states were derived once. */
import { afterEach, describe, expect, it } from 'vitest';

import { expectIssueStates, issueStateGaps, noteIssueStatesFailed, noteIssueStatesKnown, resetIssueStatesKnownForTests } from '../issue-states-known.js';

const projects = ['b', 'a', 'c'].map((key) => ({ key, config: { path: `/p/${key}` } }));

describe('issueStateGaps', () => {
  afterEach(resetIssueStatesKnownForTests);

  it('lists the projects with issues until their states are known, and a failing one apart', () => {
    expect(issueStateGaps(projects)).toEqual({ waiting: [], failed: [] });
    expectIssueStates(['/p/a', '/p/b', '/p/not-registered']);
    expect(issueStateGaps(projects)).toEqual({ waiting: ['a', 'b'], failed: [] });
    noteIssueStatesKnown('/p/a');
    noteIssueStatesFailed('/p/b');
    expect(issueStateGaps(projects)).toEqual({ waiting: [], failed: ['b'] });
    // The next try does not make it "waiting" again, and a failure does not make a known project unknown.
    expectIssueStates(['/p/a', '/p/b']);
    noteIssueStatesFailed('/p/a');
    expect(issueStateGaps(projects)).toEqual({ waiting: [], failed: ['b'] });
    noteIssueStatesKnown('/p/b');
    expect(issueStateGaps(projects)).toEqual({ waiting: [], failed: [] });
  });
});
