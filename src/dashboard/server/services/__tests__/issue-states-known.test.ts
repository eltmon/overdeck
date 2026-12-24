/** PAN-7255: a project counts as known only after its issue states were derived once. */
import { afterEach, describe, expect, it } from 'vitest';

import { expectIssueStates, noteIssueStatesKnown, projectsWithoutIssueStates, resetIssueStatesKnownForTests } from '../issue-states-known.js';

const projects = ['b', 'a', 'c'].map((key) => ({ key, config: { path: `/p/${key}` } }));

describe('projectsWithoutIssueStates', () => {
  afterEach(resetIssueStatesKnownForTests);

  it('lists the projects with issues until their states are known', () => {
    expect(projectsWithoutIssueStates(projects)).toEqual([]);
    expectIssueStates(['/p/a', '/p/b', '/p/not-registered']);
    expect(projectsWithoutIssueStates(projects)).toEqual(['a', 'b']);
    noteIssueStatesKnown('/p/a');
    expect(projectsWithoutIssueStates(projects)).toEqual(['b']);
    // A later refresh of a known project does not make it unknown again.
    expectIssueStates(['/p/a']);
    noteIssueStatesKnown('/p/b');
    expect(projectsWithoutIssueStates(projects)).toEqual([]);
  });
});
