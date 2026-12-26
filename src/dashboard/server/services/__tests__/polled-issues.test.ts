import { expect, it } from 'vitest';

import { polledIssueOf } from '../polled-issues.js';

it.each([
  ['GitHub', { title: 'T', state: 'in_progress', status: 'In Progress', labels: ['a'], assignee: { name: 'ada' }, updatedAt: 'x', subIssues: { total: 3, completed: 1 } },
    { title: 'T', state: 'in_progress', canonicalState: 'in_progress', rawState: 'In Progress', labels: ['a'], assignee: 'ada', updatedAt: 'x', subIssues: 3 }],
  ['Linear', { title: 'T', status: 'Shipped', stateType: 'completed', labels: [], updatedAt: 'x' },
    { title: 'T', state: 'closed', canonicalState: 'done', rawState: 'Shipped', labels: [], updatedAt: 'x' }],
  ['Jira', { title: 'T', state: 'todo', status: 'Todo', rawTrackerState: 'Selected', labels: [{ name: 'b' }], updatedAt: 'x' },
    { title: 'T', state: 'open', canonicalState: 'todo', rawState: 'Selected', labels: ['b'], updatedAt: 'x' }],
])('reads a %s row', (_tracker, row, expected) => {
  expect(polledIssueOf(row)).toEqual(expected);
});
